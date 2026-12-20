import { hash, type Store } from '../store/db.js';
import { PublicError } from '../config.js';
import type { Intervals } from '../adapters/intervals.js';
import { metrics, scale, type Workout } from '../engine/workout.js';
import { zwo } from '../engine/zwo.js';

type Ftp = { reference_ftp: number; working_ftp: number };
type Entry = { original: Workout; xml: string };
type Schedule = { uid: string; date: string; workout_id: string; event_id: number };
function factor(ftp: Ftp) {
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
    private db: Store,
    private sub: string,
    private api: Intervals,
  ) {}
  private save(original: Workout, scaled: Workout) {
    const xml = zwo(scaled);
    const workout_id = hash(JSON.stringify([this.sub, original, xml]));
    this.db.put('workout:' + this.sub, workout_id, { original, xml });
    return { workout_id, uri: 'zwift://workouts/' + workout_id + '.zwo', ...metrics(scaled) };
  }
  build(w: Workout) {
    return { ...this.save(w, w), zwo: zwo(w) };
  }
  read(id: string) {
    const entry = this.db.get<Entry>('workout:' + this.sub, id);
    if (!entry) throw new PublicError('Workout not found.');
    return entry;
  }
  private get plans() {
    return this.db.get<Schedule[]>('plans', this.sub) ?? [];
  }
  private async ftp() {
    let ftp = this.db.get<Ftp>('ftp', this.sub);
    if (!ftp) ftp = await this.profile();
    return factor({ reference_ftp: ftp.reference_ftp, working_ftp: ftp.working_ftp });
  }
  async profile() {
    const profile = await this.api.profile();
    let ftp = this.db.get<Ftp>('ftp', this.sub);
    if (!ftp) {
      ftp = { reference_ftp: profile.ftp, working_ftp: profile.ftp };
      this.db.put('ftp', this.sub, ftp);
    }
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
    const saved = this.save(original, scaled);
    const info = { ...saved, date, target, ...ftp };
    if (target === 'local')
      return { ...info, hint: 'Download the resource into Dokumente/Zwift/Workouts/<ID>.' };
    const uid = 'zwift-mcp-' + hash(JSON.stringify([this.sub, date, original]));
    const { id } = await this.api.schedule(uid, date, original.name, zwo(scaled));
    this.db.put('plans', this.sub, [
      ...this.plans.filter((p) => p.uid !== uid),
      { date, uid, event_id: id, workout_id: saved.workout_id },
    ]);
    return { ...info, event_id: id };
  }
  async remove(id: number) {
    await this.api.remove(id);
    this.db.put(
      'plans',
      this.sub,
      this.plans.filter((p) => p.event_id !== id),
    );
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
    this.db.put('ftp', this.sub, next);
    const updated: number[] = [],
      failed: number[] = [],
      skipped: number[] = [];
    if (reschedule) {
      for (const p of this.plans.filter((p) => p.date > today)) {
        try {
          const events = await this.api.events({ from: p.date, to: p.date });
          if (!events.some((e) => e.id === p.event_id && e.uid === p.uid)) {
            skipped.push(p.event_id);
            continue;
          }
          await this.schedule(this.read(p.workout_id).original, p.date, 'intervals', true);
          updated.push(p.event_id);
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
