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
    let id: number;
    try {
      ({ id } = await this.api.schedule(uid, date, original.name, zwo(scaled)));
    } catch (error) {
      const reason = error instanceof PublicError ? ' ' + error.message : '';
      throw new PublicError(
        'The workout was saved in MetricCore, but the Intervals upload outcome is uncertain.' +
          ' Check the Intervals calendar before retrying.' +
          reason,
        { cause: error },
      );
    }
    try {
      await this.metric.saveScheduledWorkout({
        date,
        uid,
        event_id: id,
        workout_id: saved.workout_id,
      });
    } catch (error) {
      const reason = error instanceof PublicError ? ' ' + error.message : '';
      throw new PublicError(
        `Intervals event ${id} was saved, but its MetricCore scheduling record was not confirmed.` +
          ' Check the calendar and retry the same workout and date only after confirming UID upsert support.' +
          reason,
        { cause: error },
      );
    }
    return { ...info, event_id: id };
  }
  async remove(id: number) {
    await this.api.remove(id);
    try {
      await this.metric.deleteScheduledWorkout(id);
    } catch (error) {
      const reason = error instanceof PublicError ? ' ' + error.message : '';
      throw new PublicError(
        `Intervals event ${id} was deleted, but removal of its MetricCore scheduling record was not confirmed.` +
          reason,
        { cause: error },
      );
    }
    return { deleted: id };
  }
  async update(kind: 'work' | 'reference', watts: number, reschedule: boolean) {
    if (reschedule)
      throw new PublicError(
        'Automatic workout rescheduling is temporarily disabled. FTP was not changed; set reschedule_future=false.',
      );
    const current = await this.ftp();
    const next = { reference_ftp: current.reference_ftp, working_ftp: current.working_ftp };
    if (kind === 'reference') {
      const profile = await this.api.profile();
      try {
        await this.api.setReference(profile.id, watts);
      } catch (error) {
        const reason = error instanceof PublicError ? ' ' + error.message : '';
        throw new PublicError(
          'The Intervals FTP update could not be confirmed; the new FTP was not saved to MetricCore.' +
            ' Check Intervals before retrying.' +
            reason,
          { cause: error },
        );
      }
      next.reference_ftp = watts;
    } else next.working_ftp = watts;
    try {
      await this.metric.savePlannerFtp(next);
    } catch (error) {
      if (kind !== 'reference') throw error;
      const reason = error instanceof PublicError ? ' ' + error.message : '';
      throw new PublicError(
        'The Intervals reference FTP was updated, but its MetricCore update was not confirmed.' +
          ' Check both services before retrying.' +
          reason,
        { cause: error },
      );
    }
    return {
      ...factor(next),
      updated: [],
      failed: [],
      skipped: [],
      ...(kind === 'reference' && { reminder: 'Set the same FTP in Zwift.' }),
    };
  }
}
