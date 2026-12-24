import { hash } from '../store/db.js';
import { PublicError } from '../config.js';
import type { Intervals } from '../adapters/intervals.js';
import type { MetricCore } from '../adapters/metriccore.js';
import { metrics, scale, workout, type Workout } from '../engine/workout.js';
import { zwo } from '../engine/zwo.js';

type Ftp = { reference_ftp: number; working_ftp: number };
type ScaledFtp = Ftp & { factor: number; warning?: string };
type Entry = { original: Workout; xml: string };
function factor(ftp: Ftp): ScaledFtp {
  const factor = ftp.working_ftp / ftp.reference_ftp;
  return {
    ...ftp,
    factor,
    ...((factor < 0.85 || factor > 1.15) && {
      warning: 'Large FTP difference. Consider an FTP test.',
    }),
  };
}
export class Planner {
  constructor(
    private sub: string,
    private api: Intervals,
    private metric: MetricCore,
  ) {}
  private async save(original: Workout, scaled: Workout) {
    const xml = zwo(scaled);
    const workout_id = hash(JSON.stringify([this.sub, original, xml]));
    await this.metric.savePlannerWorkout(workout_id, { original, xml });
    return { workout_id, uri: 'zwift://workouts/' + workout_id + '.zwo', ...metrics(scaled) };
  }
  async build(w: Workout) {
    return { ...(await this.save(w, w)), zwo: zwo(w) };
  }
  async read(id: string): Promise<Entry> {
    const entry = await this.metric.plannerWorkout(id);
    return {
      original: workout.parse(entry.original),
      xml: entry.xml,
    };
  }
  private async ftp(): Promise<ScaledFtp> {
    const ftp = await this.metric.plannerFtp();
    if (typeof ftp.reference_ftp === 'number' && typeof ftp.working_ftp === 'number')
      return factor({ reference_ftp: ftp.reference_ftp, working_ftp: ftp.working_ftp });
    const profile = await this.api.profile();
    const initialized = {
      reference_ftp: ftp.reference_ftp ?? profile.ftp,
      working_ftp: ftp.working_ftp ?? ftp.reference_ftp ?? profile.ftp,
    };
    await this.metric.savePlannerFtp(initialized);
    return factor(initialized);
  }
  async profile() {
    const profile = await this.api.profile();
    const current = await this.metric.plannerFtp();
    const ftp = {
      reference_ftp: current.reference_ftp ?? profile.ftp,
      working_ftp: current.working_ftp ?? current.reference_ftp ?? profile.ftp,
    };
    if (current.reference_ftp === null || current.working_ftp === null)
      await this.metric.savePlannerFtp(ftp);
    return { ...profile, ...factor(ftp) };
  }
  async zones() {
    const p = await this.profile();
    return {
      working_ftp: p.working_ftp,
      zones:
        p.power_zones?.map((percent, i) => ({
          name: p.power_zone_names?.[i] ?? 'Z' + (i + 1),
          percent,
          upper_watts: Math.round((p.working_ftp * percent) / 100),
        })) ?? [],
    };
  }
  async schedule(original: Workout, date: string, target: 'local' | 'intervals', rescale: boolean) {
    const ftp = rescale ? await this.ftp() : undefined;
    const scaled = ftp ? scale(original, ftp.factor) : original;
    const saved = await this.save(original, scaled);
    const info = { ...saved, date, target, ...ftp };
    if (target === 'local')
      return { ...info, hint: 'Download the resource into Dokumente/Zwift/Workouts/<ID>.' };
    const uid = 'zwift-mcp-' + hash(JSON.stringify([this.sub, date, original]));
    const { id } = await this.api.schedule(uid, date, original.name, zwo(scaled));
    await this.metric.saveScheduledWorkout({
      date,
      uid,
      event_id: id,
      workout_id: saved.workout_id,
    });
    return { ...info, event_id: id };
  }
  async remove(id: number) {
    await this.api.remove(id);
    await this.metric.deleteScheduledWorkout(id);
    return { deleted: id };
  }
  async update(kind: 'work' | 'reference', watts: number, reschedule: boolean, today: string) {
    const current = await this.ftp();
    const next = { reference_ftp: current.reference_ftp, working_ftp: current.working_ftp };
    if (kind === 'reference') {
      const profile = await this.api.profile();
      await this.api.setReference(profile.id, watts);
      next.reference_ftp = watts;
    } else next.working_ftp = watts;
    await this.metric.savePlannerFtp(next);
    const updated: number[] = [],
      failed: number[] = [],
      skipped: number[] = [];
    if (reschedule) {
      const future = await this.metric.scheduledWorkouts(today, '9999-12-31');
      for (const p of future.filter((plan) => plan.date > today)) {
        try {
          const events = await this.api.events({ from: p.date, to: p.date });
          if (!events.some((e) => e.id === p.event_id && e.uid === p.uid)) {
            skipped.push(p.event_id);
            continue;
          }
          const original = (await this.read(p.workout_id)).original;
          const result = await this.schedule(original, p.date, 'intervals', true);
          if (!('event_id' in result)) throw new PublicError('Workout was not scheduled.');
          updated.push(result.event_id);
        } catch {
          failed.push(p.event_id);
        }
      }
    }
    return {
      ...factor(next),
      updated,
      failed,
      skipped,
      ...(kind === 'reference' && { reminder: 'Set the same FTP in Zwift.' }),
    };
  }
}
