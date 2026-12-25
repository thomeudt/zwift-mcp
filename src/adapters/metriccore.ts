import { dailyPlan, type DailyPlan, compareDay } from '../engine/dailyPlan.js';
import { z } from 'zod';
import { PublicError } from '../config.js';
const str = z.string().optional(),
  num = z.number().optional(),
  bool = z.boolean().optional();
const object = z.record(z.string(), z.unknown());
const dailyRevision = z.int().nonnegative();
const existingRevision = dailyRevision.positive();
const coachingContext = z.object({
  as_of: z.iso.date(),
  history: z.object({ from: z.iso.date(), to: z.iso.date() }),
  planning_horizon: z.object({ from: z.iso.date(), to: z.iso.date() }),
  strategy: z.looseObject({
    plan_id: z.string().nullable(),
    revision: z.number().nullable(),
    targets: z.object({
      ftp_w: z.number().nullable(),
      weight_kg: z.number().nullable(),
      body_comp: object.nullable(),
    }),
  }),
  readiness: object,
  strength: object,
  cycling: z.looseObject({
    planner_ftp: z.object({
      reference_ftp: z.number().nullable(),
      working_ftp: z.number().nullable(),
      updated_at: z.string().nullable(),
    }),
    manual_observations: z.array(object).nullable(),
  }),
  planning: z.looseObject({
    today: object.nullable(),
    upcoming: z.array(object),
    recent_comparison: z.array(object),
    missing_dates: z.array(z.iso.date()),
  }),
  data_quality: z.looseObject({
    duplicate_dates: z.array(object).nullable(),
    invalid_records: z.array(object),
    limitations: z.array(z.string()),
  }),
});
const dailyConflict =
  'Daily plan conflict. Read the plan again, show the differences, and reapply the change before saving. No changes were made.';
export const gymSet = z.strictObject({
  exercise: z.string().min(1),
  planned_reps: str,
  planned_load: str,
  reps: num,
  load: num,
  RIR: str,
  tempo: str,
});
export const morningCheck = z.strictObject({
  energy: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe('Reported energy, e.g. fit or tired. Omit if unreported.')
    .optional(),
  soreness: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe('Reported muscle soreness, e.g. none or sore quadriceps. Omit if unreported.')
    .optional(),
  discomfort: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe('Reported general complaints, e.g. none or stiff neck. Omit if unreported.')
    .optional(),
});
export const changes = z.strictObject({
  version: str,
  stress: str,
  sleep_h: num,
  morning_weight_kg: num,
  morning_check: morningCheck.optional(),
  gym: z
    .strictObject({
      done: bool,
      session_type: str,
      sets: z.array(gymSet).optional(),
      feels: object.optional(),
      pump_notes: str,
    })
    .optional(),
  ride: z
    .strictObject({
      done: bool,
      duration_min: num,
      NP_W: num,
      avg_HR: num,
      cadence_rpm: num,
      HF_drift_pct: num,
      HR_drift_pct: num,
      RPE: num,
      carbs_g_per_h: num,
      notes: str,
    })
    .optional(),
  nutrition: z
    .strictObject({
      breakfast_desc: str,
      lunch_desc: str,
      dinner_desc: str,
      snacks_desc: str,
      totals_P_g: z.number().min(0).max(400).optional(),
      totals_C_g: z.number().min(0).max(800).optional(),
      totals_F_g: z.number().min(0).max(300).optional(),
      totals_kcal: z.int().optional(),
      estimate_confidence_0_1: z.number().min(0).max(1).optional(),
      estimate_notes: z.string().max(240).optional(),
      estimate_source: z.literal('llm').optional(),
      estimate_at: z.iso.datetime({ offset: true }).optional(),
      pre_desc: str,
      hydration_total_l: num,
    })
    .optional(),
  supps: object.optional(),
  body: object.optional(),
  notes: str,
});
type Fields = Record<string, unknown>;
export type PlannerFtp = { reference_ftp: number | null; working_ftp: number | null };
export type ScheduledWorkout = {
  uid: string;
  date: string;
  workout_id: string;
  event_id: number;
};
const page = z.object({
  items: z.array(
    z.object({ id: z.int(), date: z.iso.date(), data: z.looseObject({ date: z.iso.date() }) }),
  ),
  pagination: z.object({ hasMore: z.boolean(), nextOffset: z.int().nullable() }),
});
type Row = z.infer<typeof page>['items'][number];
export class MetricCore {
  constructor(
    private base: string,
    private token: () => Promise<string>,
  ) {}
  private async call(
    path: string,
    method = 'GET',
    body?: Fields,
    headers: Record<string, string> = {},
  ) {
    const res = await fetch(this.base + '/api/' + path, {
      method,
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
      headers: {
        authorization: 'Bearer ' + (await this.token()),
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    });
    if (path.startsWith('training/masterplan')) {
      if (res.status === 409)
        throw new PublicError(
          'Masterplan version or selection changed. Reload the plan and reapply your changes.',
        );
      if (res.status === 404) {
        const error = object.safeParse(await res.json().catch(() => undefined));
        const code = error.success ? error.data.error : undefined;
        if (
          code === 'version_not_found' ||
          code === 'section_not_found' ||
          code === 'no_plan_selected'
        )
          throw new PublicError('Masterplan: ' + code.replaceAll('_', ' ') + '.');
        throw new PublicError('Masterplan requires the updated MetricCore backend.');
      }
      if (res.status === 400)
        throw new PublicError(
          'Invalid masterplan revision or structured section. Check the version and preserve the JSON section format.',
        );
    }
    if (path.startsWith('actuals/by-date/')) {
      if (res.status === 409)
        throw new PublicError(
          'Training entry could not be updated: the date has multiple records, incompatible stored data, or changed concurrently. Review the records before retrying.',
        );
      if (res.status === 404)
        throw new PublicError('Atomic training updates require the updated MetricCore backend.');
    }
    if (res.status === 409 && path.startsWith('daily-plans/')) throw new PublicError(dailyConflict);
    if (res.status === 404 && path.startsWith('daily-plans/') && method === 'POST')
      throw new PublicError('The source daily plan no longer exists. Read it again before moving.');
    if (res.status === 404 && path.startsWith('daily-plans'))
      throw new PublicError('Daily plans require the updated MetricCore backend.');
    if (
      res.status === 400 &&
      ((method === 'PUT' && path.startsWith('daily-plans/')) ||
        (method === 'PATCH' && path.startsWith('actuals/by-date/')))
    ) {
      const error = object.safeParse(await res.json().catch(() => undefined));
      if (
        error.success &&
        typeof error.data.error === 'string' &&
        (error.data.error ===
          'Each gym.targets entry must describe one set type. Split top and backoff sets or different set schemes into separate entries.' ||
          /^Invalid value at [A-Za-z0-9._[\]]{1,100}$/.test(error.data.error))
      )
        throw new PublicError(error.data.error);
      throw new PublicError(
        path.startsWith('daily-plans/')
          ? 'Invalid daily plan. Check its fields and date.'
          : 'Invalid training update. Check its fields.',
      );
    }
    if (!res.ok) throw new PublicError('MetricCore request failed (HTTP ' + res.status + ').');
    return object.parse(await res.json());
  }
  async intervalsConfig() {
    const result = await this.call('integrations/intervals/config');
    const config = z
      .strictObject({
        connected: z.boolean(),
        athlete_id: z.string().optional(),
        workout_type: z.string().optional(),
      })
      .parse(result);
    if (!config.connected)
      throw new PublicError('No Intervals account is connected to this MetricCore user.');
    return { connected: true as const };
  }
  async intervalsRequest(
    path: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
    params: Record<string, string> = {},
    body?: Fields,
  ) {
    if (!/^[\w/-]+$/.test(path) || path.includes('..'))
      throw new PublicError('Invalid Intervals operation.');
    await this.intervalsConfig();
    const query = new URLSearchParams(params);
    const suffix = query.size ? '?' + query.toString() : '';
    return this.call('integrations/intervals/' + path + suffix, method, body);
  }
  async plannerFtp() {
    return z
      .object({
        reference_ftp: z.number().positive().nullable(),
        working_ftp: z.number().positive().nullable(),
      })
      .parse(await this.call('planner/ftp'));
  }
  async savePlannerFtp(ftp: { reference_ftp: number; working_ftp: number }) {
    return z
      .object({ reference_ftp: z.number().positive(), working_ftp: z.number().positive() })
      .parse(await this.call('planner/ftp', 'PUT', ftp));
  }
  async savePlannerWorkout(id: string, value: { original: unknown; xml: string }) {
    const result = await this.call('planner/workouts/' + encodeURIComponent(id), 'PUT', {
      workout_id: id,
      ...value,
    });
    if (result.workout_id !== id) throw new PublicError('Unexpected saved workout identifier.');
  }
  async plannerWorkout(id: string) {
    const result = await this.call('planner/workouts/' + encodeURIComponent(id));
    if (result.workout_id !== id) throw new PublicError('Unexpected workout identifier.');
    return { original: result.original, xml: z.string().parse(result.xml) };
  }
  async scheduledWorkouts(from: string, to: string) {
    return z
      .array(
        z.object({
          uid: z.string().min(1),
          date: z.iso.date(),
          workout_id: z.string().min(1),
          event_id: z.int().positive(),
        }),
      )
      .parse(
        (await this.call('planner/scheduled-workouts?' + new URLSearchParams({ from, to }))).items,
      );
  }
  async saveScheduledWorkout(item: ScheduledWorkout) {
    await this.call('planner/scheduled-workouts/' + encodeURIComponent(item.uid), 'PUT', item);
  }
  async deleteScheduledWorkout(eventId: number) {
    await this.call('planner/scheduled-workouts/' + eventId, 'DELETE');
  }
  weight(end: string, days: number | 'all') {
    return this.call('weight/series?end=' + end + '&days=' + days);
  }
  nutrition(date: string) {
    return this.call('nutrition/summary?date=' + date);
  }
  measurements(date?: string) {
    return this.call('measurements' + (date ? '?date=' + date : ''));
  }
  dashboard(date: string) {
    return this.call('training/dashboard?date=' + date);
  }
  async coachingContext(date: string, historyDays: number, planningDays: number, timezone: string) {
    const query = new URLSearchParams({
      date,
      history_days: String(historyDays),
      planning_days: String(planningDays),
      timezone,
    });
    const result = coachingContext.parse(await this.call('training/coaching-context?' + query));
    if (
      result.as_of !== date ||
      result.history.to !== date ||
      result.planning_horizon.from !== date
    )
      throw new PublicError('MetricCore returned an inconsistent coaching context.');
    return result;
  }
  masterplan(section?: string, version?: number) {
    const query = new URLSearchParams();
    if (section !== undefined) query.set('section', section);
    if (version !== undefined) query.set('version', String(version));
    return this.call('training/masterplan?' + query);
  }
  saveMasterplan(revision: {
    markdown: string;
    plan_id: string;
    expected_version: number;
    version?: number;
  }) {
    return this.call('training/masterplan', 'PUT', revision);
  }
  masterplanHistory(limit: number, offset: number) {
    return this.call(
      'training/masterplan/history?' +
        new URLSearchParams({ limit: String(limit), offset: String(offset) }),
    );
  }
  async savePlan(plan: DailyPlan, revision: number) {
    const expected = dailyRevision.parse(revision);
    const result = await this.call('daily-plans/' + plan.date, 'PUT', plan, {
      'If-Match': String(expected),
    });
    const saved = dailyPlan.parse(result.plan);
    const savedRevision = existingRevision.parse(result.revision);
    if (saved.date !== plan.date) throw new PublicError('Unexpected saved plan date.');
    return { date: saved.date, status: saved.status, plan: saved, revision: savedRevision };
  }
  async getPlan(date: string) {
    const result = await this.call('daily-plans/' + date);
    const plan = dailyPlan.nullable().parse(result.plan);
    const revision = dailyRevision.parse(result.revision);
    if (plan && plan.date !== date) throw new PublicError('Unexpected plan date.');
    if (!!plan !== revision > 0) throw new PublicError('Inconsistent daily plan revision.');
    return { date, plan, revision, has_plan: !!plan };
  }
  async listPlans(from: string, to: string) {
    if (Date.parse(to) - Date.parse(from) >= 366 * 86400000)
      throw new PublicError('Select at most 366 days.');
    const result = await this.call('daily-plans?' + new URLSearchParams({ from, to }));
    const items = z.array(dailyPlan).parse(result.items);
    const revisions = z.record(z.iso.date(), existingRevision).parse(result.revisions);
    if (items.some((plan) => !Object.hasOwn(revisions, plan.date)))
      throw new PublicError('Missing daily plan revision.');
    return { items, revisions };
  }
  async movePlan(
    date: string,
    destination: string,
    revision: number,
    targetRevision: number,
    swap: boolean,
  ) {
    if (date === destination) throw new PublicError('Source and destination dates must differ.');
    const result = await this.call(
      'daily-plans/' + date + '/move',
      'POST',
      { destination, targetRevision: dailyRevision.parse(targetRevision), swap },
      { 'If-Match': String(existingRevision.parse(revision)) },
    );
    const plan = dailyPlan.parse(result.plan);
    const savedRevision = existingRevision.parse(result.revision);
    const swappedPlan = dailyPlan.nullable().parse(result.swappedPlan);
    const swappedRevision = existingRevision.nullable().parse(result.swappedRevision);
    if (
      plan.date !== destination ||
      !!swappedPlan !== swap ||
      (swappedPlan && swappedPlan.date !== date) ||
      !!swappedPlan !== (swappedRevision !== null)
    )
      throw new PublicError('Unexpected moved plan response.');
    return {
      plan,
      revision: savedRevision,
      swappedPlan,
      swappedRevision,
      warning: 'Moving or swapping a daily plan does not move workouts in Intervals.icu or Zwift.',
    };
  }
  async comparePlan(date: string) {
    const [{ plan }, row] = await Promise.all([this.getPlan(date), this.day(date)]);
    return compareDay(date, plan, row?.data);
  }
  async list({
    limit = 30,
    offset = 0,
    from,
    to,
  }: {
    limit?: number;
    offset?: number;
    from?: string;
    to?: string;
  }) {
    const items: Row[] = [];
    let cursor = offset;
    while (items.length < limit) {
      const result = page.parse(await this.call('actuals?limit=' + limit + '&offset=' + cursor));
      for (const row of result.items) {
        if (from && row.date < from) return items;
        if (!to || row.date <= to) items.push(row);
        if (items.length === limit || (from && from === to && items.length)) return items;
      }
      if (!result.pagination.hasMore) break;
      const next = result.pagination.nextOffset;
      if (next === null || next <= cursor) throw new PublicError('Invalid MetricCore pagination.');
      cursor = next;
    }
    return items;
  }
  async day(date: string) {
    return (await this.list({ from: date, to: date, limit: 30 }))[0];
  }
  async actualsInRange(from: string, to: string) {
    const items: Row[] = [];
    let offset = 0;
    for (;;) {
      const query = new URLSearchParams({ from, to, limit: '100', offset: String(offset) });
      const result = page.parse(await this.call('actuals?' + query));
      items.push(...result.items);
      if (!result.pagination.hasMore) return items;
      const next = result.pagination.nextOffset;
      if (next === null || next <= offset || items.length >= 1000)
        throw new PublicError('Cannot safely read all training records in the comparison period.');
      offset = next;
    }
  }
  async write(date: string, patch: z.infer<typeof changes>, append = false) {
    const result = z
      .object({ date: z.iso.date(), id: z.int(), before: object, after: object })
      .parse(await this.call('actuals/by-date/' + date, 'PATCH', { changes: patch, append }));
    if (result.date !== date) throw new PublicError('Unexpected updated training date.');
    return result;
  }
}
