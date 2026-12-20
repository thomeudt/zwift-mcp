import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { PublicError, type Config } from '../config.js';
import type { Store } from '../store/db.js';

export const identifier = z.string().regex(/^[\w-]{1,128}$/);
export type Range = { from: string; to: string };
const query = ({ from, to }: Range) => ({ oldest: from, newest: to });
const number = z.number().nullish();
const summary = z.object({
  id: z.union([z.int(), identifier]),
  name: z.string().nullish(),
  type: z.string().nullish(),
  average_heartrate: number,
  decoupling: number,
  moving_time: number,
  elapsed_time: number,
});
const activity = summary.extend({
  start_date_local: z.string(),
  icu_average_watts: number,
  icu_weighted_avg_watts: number,
  distance: number,
  total_elevation_gain: number,
  icu_training_load: number,
  average_cadence: number,
});
const lap = summary.extend({
  average_watts: number,
  weighted_average_watts: number,
  start_time: number,
  end_time: number,
});
const event = z.object({
  id: z.int(),
  uid: z.string().nullish(),
  name: z.string().nullish(),
  start_date_local: z.string(),
  category: z.string(),
  type: z.string().nullish(),
});
const sport = z.object({
  id: z.int(),
  ftp: z.number().positive(),
  indoor_ftp: number,
  power_zones: z.array(z.number()).nullish(),
  power_zone_names: z.array(z.string()).nullish(),
  hr_zones: z.array(z.number()).nullish(),
});
export const rideTypes = [
  'Ride',
  'VirtualRide',
  'GravelRide',
  'MountainBikeRide',
  'EBikeRide',
  'EMountainBikeRide',
  'Handcycle',
  'Velomobile',
];
export class Intervals {
  private root: string;
  constructor(
    private c: Config,
    private store: Store,
    private sub: string,
  ) {
    this.root = '/athlete/' + c.INTERVALS_ATHLETE_ID;
  }
  private async call(
    path: string,
    params: Record<string, string> = {},
    method = 'GET',
    body?: unknown,
  ): Promise<unknown> {
    // One external athlete per credential. See docs/ASSUMPTIONS.md.
    const id = this.c.INTERVALS_ATHLETE_ID;
    const owner = this.store.get<string>('athlete-owner', id);
    if (owner && owner !== this.sub)
      throw new PublicError('No Intervals athlete linked to this account.');
    if (!owner) this.store.put('athlete-owner', id, this.sub);
    const url = new URL('https://intervals.icu/api/v1' + path);
    url.search = new URLSearchParams(params).toString();
    const authorization =
      'Basic ' + Buffer.from('API_KEY:' + this.c.INTERVALS_API_KEY).toString('base64');
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, {
        headers: { authorization, 'content-type': 'application/json' },
        method,
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) return method === 'DELETE' ? undefined : res.json();
      await res.body?.cancel();
      if (attempt >= 2 || (res.status !== 429 && res.status < 500))
        throw new PublicError('Intervals request failed (HTTP ' + res.status + ').');
      await delay(
        Math.min(
          10000,
          Math.max(300 * 2 ** attempt, (Number(res.headers.get('retry-after')) || 0) * 1000),
        ),
      );
    }
  }
  async schedule(uid: string, date: string, name: string, xml: string) {
    return z.object({ id: z.int() }).parse(
      await this.call(this.root + '/events', { upsertOnUid: 'true' }, 'POST', {
        uid,
        category: 'WORKOUT',
        start_date_local: date + 'T00:00:00',
        type: this.c.INTERVALS_WORKOUT_TYPE,
        name,
        filename: 'workout.zwo',
        file_contents: xml,
      }),
    );
  }
  async events(range: Range) {
    return z
      .array(event)
      .parse(await this.call(this.root + '/events', { ...query(range), category: 'WORKOUT' }))
      .filter((e) => e.category === 'WORKOUT');
  }
  async remove(id: number) {
    const item = event.parse(await this.call(this.root + '/events/' + id));
    if (item.category !== 'WORKOUT' || item.id !== id)
      throw new PublicError('Expected a workout event.');
    await this.call(this.root + '/events/' + id, {}, 'DELETE');
  }
  async activities(range: Range, type?: string) {
    return z
      .array(activity)
      .parse(await this.call(this.root + '/activities', query(range)))
      .filter((a) => (type ? a.type === type : rideTypes.includes(a.type ?? '')));
  }
  async activity(id: string) {
    return activity.parse(await this.call('/activity/' + identifier.parse(id)));
  }
  async laps(id: string) {
    return (
      z
        .object({ icu_intervals: z.array(lap).nullish() })
        .parse(await this.call('/activity/' + identifier.parse(id) + '/intervals')).icu_intervals ??
      []
    );
  }
  async streams(id: string, types: string[], stride: number) {
    const data = z
      .array(z.object({ type: z.string(), data: z.array(z.number().nullable()).nullable() }))
      .parse(
        await this.call('/activity/' + identifier.parse(id) + '/streams.json', {
          types: types.join(','),
          includeDefaults: 'false',
        }),
      );
    return data
      .filter((s) => types.includes(s.type))
      .map((s) => ({ ...s, data: s.data?.filter((_, i) => i % stride === 0) ?? [] }));
  }
  async load(range: Range) {
    return z
      .array(z.object({ id: z.iso.date(), ctl: number, atl: number }))
      .parse(await this.call(this.root + '/wellness', query(range)))
      .map(({ id, ctl, atl }) => ({
        date: id,
        ctl,
        atl,
        form: typeof ctl === 'number' && typeof atl === 'number' ? ctl - atl : null,
      }));
  }
  async profile() {
    const [athlete, settings] = await Promise.all([
      this.call(this.root),
      this.call(this.root + '/sport-settings/Ride'),
    ]);
    const { weight, icu_weight } = z.object({ weight: number, icu_weight: number }).parse(athlete);
    return { ...sport.parse(settings), weight: weight ?? icu_weight };
  }
  async setReference(id: number, ftp: number) {
    await this.call(this.root + '/sport-settings/' + id, {}, 'PUT', { ftp });
  }
  async compare(id: string, interval_id?: string) {
    const a = interval_id ? undefined : await this.activity(id);
    const l = interval_id
      ? (await this.laps(id)).find((x) => String(x.id) === interval_id)
      : undefined;
    if (!a && !l) throw new PublicError('Interval not found.');
    const watts = a?.icu_average_watts ?? l?.average_watts ?? null;
    const hr = a?.average_heartrate ?? l?.average_heartrate ?? null;
    return {
      activity_id: id,
      interval_id,
      average_watts: watts,
      NP_W: a?.icu_weighted_avg_watts ?? l?.weighted_average_watts ?? null,
      avg_HR: hr,
      watts_per_bpm: hr && typeof watts === 'number' ? watts / hr : null,
      decoupling_pct: a?.decoupling ?? l?.decoupling ?? null,
    };
  }
}
export function importedRide(a: z.infer<typeof activity>) {
  if (!rideTypes.includes(a.type ?? '')) throw new PublicError('Expected a cycling activity.');
  const duration = a.moving_time ?? a.elapsed_time;
  // MetricCore names this HF_drift_pct. See docs/ASSUMPTIONS.md.
  return {
    done: true,
    ...(typeof duration === 'number' && { duration_min: Math.round(duration / 60) }),
    ...(typeof a.icu_weighted_avg_watts === 'number' && { NP_W: a.icu_weighted_avg_watts }),
    ...(typeof a.average_heartrate === 'number' && { avg_HR: a.average_heartrate }),
    ...(typeof a.average_cadence === 'number' && { cadence_rpm: a.average_cadence }),
    ...(typeof a.decoupling === 'number' && {
      HR_drift_pct: a.decoupling,
      HF_drift_pct: a.decoupling,
    }),
    ...(a.name && { notes: a.name }),
  };
}
