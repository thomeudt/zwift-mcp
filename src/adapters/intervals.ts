import { z } from 'zod';
import { PublicError } from '../config.js';
import type { MetricCore } from './metriccore.js';

export const identifier = z.string().regex(/^[\w-]{1,128}$/);
export type Range = { from: string; to: string };
const query = ({ from, to }: Range) => ({ from, to });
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
const contextActivity = activity.extend({
  start_date: z.string().nullish(),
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
const contextEvent = event.extend({
  moving_time: number,
  icu_training_load: number,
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
  constructor(private metric: MetricCore) {}

  async schedule(uid: string, date: string, name: string, xml: string) {
    return z.object({ id: z.int() }).parse(
      await this.metric.intervalsRequest(
        'events',
        'POST',
        { upsert: 'true' },
        {
          uid,
          date,
          name,
          zwo_xml: xml,
        },
      ),
    );
  }
  async events(range: Range) {
    return z
      .array(event)
      .parse((await this.metric.intervalsRequest('events', 'GET', query(range))).items)
      .filter((e) => e.category === 'WORKOUT');
  }
  async contextEvents(range: Range) {
    return z
      .array(contextEvent)
      .parse((await this.metric.intervalsRequest('events', 'GET', query(range))).items)
      .filter(
        (e) =>
          (e.category === 'WORKOUT' && (!e.type || rideTypes.includes(e.type))) ||
          (e.category === 'NOTE' && !!e.type && rideTypes.includes(e.type)),
      );
  }
  async remove(id: number) {
    const item = event.parse((await this.metric.intervalsRequest('events/' + id)).event);
    if (item.category !== 'WORKOUT' || item.id !== id)
      throw new PublicError('Expected a workout event.');
    await this.metric.intervalsRequest('events/' + id, 'DELETE');
  }
  async activities(range: Range, type?: string) {
    return z
      .array(activity)
      .parse(
        (
          await this.metric.intervalsRequest('activities', 'GET', {
            ...query(range),
            ...(type && { type }),
          })
        ).items,
      )
      .filter((a) => (type ? a.type === type : rideTypes.includes(a.type ?? '')));
  }
  async contextActivities(range: Range) {
    return z
      .array(contextActivity)
      .parse((await this.metric.intervalsRequest('activities', 'GET', query(range))).items)
      .filter((a) => rideTypes.includes(a.type ?? ''));
  }
  async activity(id: string) {
    return activity.parse(
      (await this.metric.intervalsRequest('activities/' + encodeURIComponent(identifier.parse(id))))
        .activity,
    );
  }
  async laps(id: string) {
    return z
      .array(lap)
      .parse(
        (
          await this.metric.intervalsRequest(
            'activities/' + encodeURIComponent(identifier.parse(id)) + '/laps',
          )
        ).items,
      );
  }
  async streams(id: string, types: string[], stride: number) {
    const data = z
      .array(z.object({ type: z.string(), data: z.array(z.number().nullable()).nullable() }))
      .parse(
        (
          await this.metric.intervalsRequest(
            'activities/' + encodeURIComponent(identifier.parse(id)) + '/streams',
            'GET',
            {
              types: types.join(','),
              stride: String(stride),
            },
          )
        ).items,
      );
    return data.filter((s) => types.includes(s.type)).map((s) => ({ ...s, data: s.data ?? [] }));
  }
  async load(range: Range) {
    return z
      .array(z.object({ id: z.iso.date(), ctl: number, atl: number }))
      .parse((await this.metric.intervalsRequest('training-load', 'GET', query(range))).items)
      .map(({ id, ctl, atl }) => ({
        date: id,
        ctl,
        atl,
        form: typeof ctl === 'number' && typeof atl === 'number' ? ctl - atl : null,
      }));
  }
  async profile() {
    return sport
      .extend({ weight: number })
      .parse((await this.metric.intervalsRequest('profile')).profile);
  }
  async contextProfile() {
    return sport
      .extend({ ftp: z.number().positive().nullable(), weight: number })
      .parse(
        (await this.metric.intervalsRequest('profile', 'GET', { allow_missing_ftp: 'true' }))
          .profile,
      );
  }
  async setReference(_id: number, ftp: number) {
    await this.metric.intervalsRequest('profile/ftp', 'PUT', {}, { ftp });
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
