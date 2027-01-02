import {
  dailyPlan,
  type DailyPlan,
  type PlanTargetOperation,
  compareDay,
} from '../engine/dailyPlan.js';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { PublicError } from '../config.js';
import {
  actualsV2,
  actualSessionV2,
  affectedLinkV2,
  planV2,
  workoutLinkV2,
  type ActualsV2,
  type PlanV2,
} from '../engine/sessionV2.js';
import { coachingHealthContextSchema, dailySeriesSchema } from '../engine/healthContext.js';
const str = z.string().optional(),
  num = z.number().optional(),
  bool = z.boolean().optional();
const object = z.record(z.string(), z.unknown());
const dailyRevision = z.int().nonnegative();
type SessionWriteOperation =
  'plan' | 'actual' | 'import' | 'workout_link' | 'move' | 'workout_sync' | 'workout_recovery';
function parseDailyPlan(value: unknown): DailyPlan {
  const parsed = dailyPlan.parse(value);
  if (!isDeepStrictEqual(parsed, value)) {
    throw new PublicError(
      'The daily plan contains historical fields that cannot be safely preserved.',
    );
  }
  return parsed;
}
const existingRevision = dailyRevision.positive();
export const actualRevision = z.string().regex(/^(?:0|[a-f0-9]{64})$/);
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
  health: coachingHealthContextSchema.optional(),
  daily_series: dailySeriesSchema.optional(),
  strength: object,
  cycling: z.looseObject({
    planner_ftp: z.object({
      reference_ftp: z.number().nullable(),
      working_ftp: z.number().nullable(),
      updated_at: z.string().nullable(),
    }),
    manual_observations: z.array(object).nullable(),
    v2_sessions: z.array(object).nullable().optional(),
    v2_sessions_truncated: z.boolean().nullable().optional(),
  }),
  planning: z.looseObject({
    today: object.nullable(),
    upcoming: z.array(object),
    recent_comparison: z.array(object),
    missing_dates: z.array(z.iso.date()),
    actual_sessions_v2: z.array(object).nullable().optional(),
    actual_sessions_v2_truncated: z.boolean().nullable().optional(),
    mixed_training_summary: object.nullable().optional(),
  }),
  data_quality: z.looseObject({
    duplicate_dates: z.array(object).nullable(),
    invalid_records: z.array(object),
    limitations: z.array(z.string()),
    ignored_health_fields: z.array(z.string()).optional(),
  }),
});

function ignoredHealthFieldNames(input: unknown, parsed: unknown, path = 'health'): string[] {
  if (Array.isArray(input) && Array.isArray(parsed)) {
    return input.flatMap((value, index) =>
      ignoredHealthFieldNames(value, parsed[index], `${path}[]`),
    );
  }
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed)
  )
    return [];
  return Object.entries(input).flatMap(([key, value]) => {
    const childPath = `${path}.${key}`;
    if (!Object.hasOwn(parsed, key)) return [childPath];
    return ignoredHealthFieldNames(value, (parsed as Record<string, unknown>)[key], childPath);
  });
}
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
      RPE: z
        .number()
        .min(0)
        .max(10)
        .describe('Overall strength session RPE, distinct from set RIR.')
        .optional(),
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
    z.object({
      id: z.int(),
      date: z.iso.date(),
      data: z.looseObject({ date: z.iso.date() }),
      revision: actualRevision.nullable().optional(),
    }),
  ),
  actuals_write_version: z.number().optional(),
  pagination: z.object({ hasMore: z.boolean(), nextOffset: z.int().nullable() }),
});
type Row = z.infer<typeof page>['items'][number];
export class MetricCore {
  constructor(
    private base: string,
    private token: () => Promise<string>,
    private allowExperimentalSessionWrites = false,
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
    if (res.status === 409) {
      const error = object.safeParse(
        await res
          .clone()
          .json()
          .catch(() => undefined),
      );
      if (error.success && error.data.code === 'SESSION_V2_REQUIRED')
        throw new PublicError(
          'MetricCore requires v2 for this date (SESSION_V2_REQUIRED). Existing v1 days are read-only and cannot be converted when on or after the cutover. Use v2 tools only for a new day; do not retry with a v1 write.',
        );
      if (error.success && error.data.code === 'SESSION_V1_REQUIRED')
        throw new PublicError(
          'MetricCore requires a legacy v1 training day for this date (SESSION_V1_REQUIRED). Use the legacy training tools; do not retry with a v2 write.',
        );
      if (error.success && error.data.code === 'SESSION_V2_UPGRADE_REQUIRED')
        throw new PublicError(
          'This date or range contains v2 sessions. Use the versioned session tools; do not overwrite or project it as v1.',
        );
      if (error.success && error.data.code === 'PLAN_UNKNOWN_FIELDS')
        throw new PublicError(
          'The plan contains historical fields that must be retained unchanged. Do not retry by overwriting them.',
        );
    }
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
    if (path.includes('/workout-sync') && res.status === 409)
      throw new PublicError(
        'Workout operation conflict. Inspect the plan and operation status before any retry.',
      );
    if (path.includes('/workout-sync') && res.status === 404)
      throw new PublicError('Workout session or connected Intervals account was not found.');
    if (path.startsWith('v2/sessions/') && res.status === 409)
      throw new PublicError(
        'Session conflict or legacy data exists. Read the day again; do not overwrite or convert it automatically.',
      );
    if (path.startsWith('v2/sessions/') && res.status === 404)
      throw new PublicError('Versioned sessions require a compatible MetricCore backend.');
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
    const raw = object.parse(await this.call('training/coaching-context?' + query));
    const health =
      raw.health === undefined ? undefined : coachingHealthContextSchema.safeParse(raw.health);
    const invalidHealth = health !== undefined && !health.success;
    const dailySeries =
      raw.daily_series === undefined ? undefined : dailySeriesSchema.safeParse(raw.daily_series);
    const invalidDailySeries = dailySeries !== undefined && !dailySeries.success;
    const ignoredFields =
      health?.success && raw.health !== undefined
        ? [...new Set(ignoredHealthFieldNames(raw.health, health.data))].sort()
        : [];
    const sanitized = { ...raw };
    if (health?.success) sanitized.health = health.data;
    else if (invalidHealth) delete sanitized.health;
    if (dailySeries?.success) sanitized.daily_series = dailySeries.data;
    else if (invalidDailySeries) delete sanitized.daily_series;
    const quality = object.parse(sanitized.data_quality);
    const limitations = z.array(z.string()).parse(quality.limitations);
    if (invalidHealth)
      limitations.push(
        'Health observations were omitted because the upstream health section was invalid.',
      );
    if (invalidDailySeries)
      limitations.push('MetricCore daily_series was omitted because it failed validation.');
    delete quality.ignored_health_fields;
    sanitized.data_quality = {
      ...quality,
      limitations,
      ...(ignoredFields.length > 0 && { ignored_health_fields: ignoredFields }),
    };
    const result = coachingContext.parse(sanitized);
    if (
      result.as_of !== date ||
      result.history.to !== date ||
      result.planning_horizon.from !== date
    )
      throw new PublicError('MetricCore returned an inconsistent coaching context.');
    return {
      ...result,
      healthSectionStatus:
        raw.health === undefined ? 'omitted' : invalidHealth ? 'invalid' : 'available',
    } as const;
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
  async savePlan(plan: DailyPlan, revision: number, targetOperations?: PlanTargetOperation[]) {
    const expected = dailyRevision.parse(revision);
    const body = targetOperations ? { plan, targetOperations } : plan;
    const result = await this.call('daily-plans/' + plan.date, 'PUT', body, {
      'If-Match': String(expected),
    });
    const saved = parseDailyPlan(result.plan);
    const savedRevision = existingRevision.parse(result.revision);
    if (saved.date !== plan.date) throw new PublicError('Unexpected saved plan date.');
    return { date: saved.date, status: saved.status, plan: saved, revision: savedRevision };
  }
  async sessionCapabilities() {
    const capabilities = z
      .object({
        versions: z.array(z.string()),
        import_idempotency: z.boolean(),
        cutover_date: z.iso.date().nullable().optional(),
        default_format: z.enum(['v1', 'v2']).nullable().optional(),
        write_access: z.enum(['experimental', 'approved']).optional(),
        write_operations: z.record(z.string(), z.enum(['experimental', 'approved'])).optional(),
      })
      .parse(await this.call('v2/sessions/capabilities'));
    return capabilities;
  }
  async exerciseRegistry() {
    const identity = z.string().min(1);
    const name = z.object({ de: z.string(), en: z.string() });
    const variant = z.looseObject({ id: identity, name });
    const exercise = z.looseObject({
      id: identity,
      name,
      variants: z.array(variant).optional(),
    });
    const personal = z.looseObject({
      id: identity,
      name: z.string(),
      exercise_id: identity.nullable(),
      variant_id: identity.nullable(),
      revision: existingRevision,
    });
    return z
      .object({
        catalog: z.looseObject({ version: z.number(), exercises: z.array(exercise) }),
        personal: z.array(personal),
      })
      .parse(await this.call('exercises'));
  }
  private async requireSessionWriteAccess(operation: SessionWriteOperation) {
    const capabilities = await this.sessionCapabilities();
    const access = capabilities.write_operations?.[operation];
    const version =
      operation === 'actual' || operation === 'import' ? 'DAILY_ACTUALS v2' : 'DAY_PLAN v2';
    if (
      !capabilities.versions.includes(version) ||
      (access !== 'approved' && !(access === 'experimental' && this.allowExperimentalSessionWrites))
    )
      throw new PublicError(
        'Session v2 writes are not approved. Experimental writes require explicit server configuration; missing capabilities cannot be treated as approval.',
      );
  }
  async sessionTimeline(
    kind: 'plan' | 'actual',
    from: string | undefined,
    to: string | undefined,
    limit: number,
    offset: number,
  ) {
    const query = new URLSearchParams({
      kind,
      limit: String(z.int().min(1).max(100).parse(limit)),
      offset: String(z.int().nonnegative().parse(offset)),
    });
    if (from) query.set('from', z.iso.date().parse(from));
    if (to) query.set('to', z.iso.date().parse(to));
    if (from && to && from > to) throw new PublicError('Invalid timeline date range.');
    const item = z.discriminatedUnion('source', [
      z.strictObject({
        source: z.literal('legacy'),
        date: z.iso.date(),
        legacy_id: kind === 'actual' ? z.int() : z.null(),
        revision: kind === 'actual' ? z.string() : existingRevision,
        data: object,
      }),
      z.strictObject({
        source: z.literal('v2'),
        date: z.iso.date(),
        legacy_id: z.null(),
        revision: existingRevision,
        data: kind === 'actual' ? actualsV2 : planV2,
      }),
    ]);
    const result = z
      .strictObject({
        kind: z.literal(kind),
        items: z.array(item),
        pagination: z.strictObject({
          limit: z.int().positive(),
          offset: z.int().nonnegative(),
          total: z.int().nonnegative(),
          hasMore: z.boolean(),
          nextOffset: z.int().nonnegative().nullable(),
        }),
      })
      .parse(await this.call(`v2/sessions/timeline?${query}`));
    const page = result.pagination;
    const next = offset + result.items.length;
    if (
      page.offset !== offset ||
      page.limit !== limit ||
      result.items.length > limit ||
      (result.items.length > 0 && next > page.total) ||
      page.hasMore !== next < page.total ||
      (page.hasMore
        ? page.nextOffset !== next || !result.items.length
        : page.nextOffset !== null) ||
      result.items.some((entry) => entry.source === 'v2' && entry.date !== entry.data.date)
    )
      throw new PublicError('Unexpected session timeline response.');
    return result;
  }
  async sessionDay(kind: 'plans' | 'actuals', date: string) {
    const result = await this.call(`v2/sessions/${kind}/${date}`);
    const day =
      kind === 'plans'
        ? planV2.nullable().parse(result.day)
        : actualsV2.nullable().parse(result.day);
    const revision = dailyRevision.parse(result.revision);
    if ((day && day.date !== date) || !!day !== revision > 0)
      throw new PublicError('Unexpected versioned session response.');
    return { day, revision };
  }
  private sessionWorkoutPath(date: string, sessionId: string) {
    return `v2/sessions/plans/${z.iso.date().parse(date)}/sessions/${encodeURIComponent(z.string().min(1).parse(sessionId))}/workout-sync`;
  }
  async sessionWorkoutStatus(date: string, sessionId: string) {
    const operation = z
      .strictObject({
        operation_id: z.string().min(1),
        date: z.iso.date(),
        revision: existingRevision,
        workout_id: z.string().min(1),
        uid: z.string().min(1),
        athlete_id: z.string().min(1),
        start_date_local: z.string().min(1),
        workout_type: z.string().min(1),
        state: z.enum(['prepared', 'inflight', 'uncertain', 'failed', 'completed', 'released']),
        event_id: z.int().positive().nullable(),
        operation_kind: z.enum(['upload', 'delete']),
      })
      .nullable()
      .parse((await this.call(this.sessionWorkoutPath(date, sessionId))).operation);
    if (
      operation &&
      operation.date !== date &&
      ['prepared', 'inflight', 'uncertain'].includes(operation.state)
    )
      throw new PublicError(
        'An unresolved workout operation belongs to another date. Inspect it before proceeding.',
      );
    return { operation };
  }
  async previewSessionWorkout(date: string, sessionId: string) {
    const current = await this.sessionDay('plans', date);
    const day = current.day ? planV2.parse(current.day) : null;
    const session = day?.sessions.find((item) => item.session_id === sessionId);
    if (!session?.workout_link) throw new PublicError('The session has no local workout link.');
    const [config, status, workout] = await Promise.all([
      this.call('integrations/intervals/config'),
      this.sessionWorkoutStatus(date, sessionId),
      this.plannerWorkout(session.workout_link.workout_id),
    ]);
    const connection = z
      .object({
        connected: z.literal(true),
        athlete_id: z.string().min(1),
        workout_type: z.enum(['WORKOUT', 'NOTE']),
      })
      .parse(config);
    return {
      date,
      revision: current.revision,
      session,
      workout: object.parse(workout.original),
      workout_xml: workout.xml,
      account: { athlete_id: connection.athlete_id, workout_type: connection.workout_type },
      operation: status.operation,
      warning:
        'Review the account, workout and event. Upload can overwrite provider edits; missing start time uses 00:00. No provider change has been made.',
    };
  }
  private async sessionWorkoutWrite(
    date: string,
    sessionId: string,
    action: '' | '/delete' | '/reconcile' | '/cancel-prepared' | '/release',
    body: Fields,
    revision?: number,
  ) {
    await this.requireSessionWriteAccess(
      action === '' || action === '/delete' ? 'workout_sync' : 'workout_recovery',
    );
    try {
      const result = await this.call(
        this.sessionWorkoutPath(date, sessionId) + action,
        'POST',
        body,
        revision === undefined ? {} : { 'If-Match': String(existingRevision.parse(revision)) },
      );
      if (action === '/cancel-prepared')
        return z.object({ cancelled: z.literal(true) }).parse(result);
      if (action === '/release')
        return z
          .object({ released: z.literal(true), external_outcome: z.literal('unknown') })
          .parse(result);
      const day = planV2.parse(result.day);
      const savedRevision = existingRevision.parse(result.revision);
      if (day.date !== date || !day.sessions.some((item) => item.session_id === sessionId))
        throw new PublicError('Unexpected workout result. Inspect the operation before retrying.');
      return { day, revision: savedRevision };
    } catch (error) {
      if (error instanceof PublicError && !/HTTP 5\d\d/.test(error.message)) throw error;
      throw new PublicError(
        'Workout operation outcome is uncertain. Inspect its status and provider account; do not retry blindly.',
      );
    }
  }
  async syncSessionWorkout(
    date: string,
    sessionId: string,
    revision: number,
    athleteId: string,
    workoutType: 'WORKOUT' | 'NOTE',
    reviewedOperation: { operation_id: string; state: string } | null,
  ) {
    return this.sessionWorkoutWrite(
      date,
      sessionId,
      '',
      {
        confirmed: true,
        athlete_id: athleteId,
        workout_type: workoutType,
        reviewed_operation: reviewedOperation,
      },
      revision,
    );
  }
  async deleteSessionWorkout(
    date: string,
    sessionId: string,
    revision: number,
    athleteId: string,
    uid: string,
    eventId: number,
    reviewedOperation: { operation_id: string; state: string } | null,
  ) {
    return this.sessionWorkoutWrite(
      date,
      sessionId,
      '/delete',
      {
        confirmed: true,
        athlete_id: athleteId,
        uid,
        event_id: eventId,
        reviewed_operation: reviewedOperation,
      },
      revision,
    );
  }
  async reconcileSessionWorkout(
    date: string,
    sessionId: string,
    eventId: number,
    operationId: string,
  ) {
    return this.sessionWorkoutWrite(date, sessionId, '/reconcile', {
      confirmed: true,
      event_id: eventId,
      operation_id: operationId,
    });
  }
  async cancelPreparedSessionWorkout(date: string, sessionId: string, operationId: string) {
    return this.sessionWorkoutWrite(date, sessionId, '/cancel-prepared', {
      confirmed: true,
      operation_id: operationId,
    });
  }
  async releaseSessionWorkout(date: string, sessionId: string, operationId: string) {
    return this.sessionWorkoutWrite(date, sessionId, '/release', {
      confirmed: true,
      operation_id: operationId,
      provider_inspected: true,
      prior_processes_stopped: true,
      acknowledge_delayed_write: true,
    });
  }
  async saveSessionDay(kind: 'plans' | 'actuals', day: PlanV2 | ActualsV2, revision: number) {
    await this.requireSessionWriteAccess(kind === 'plans' ? 'plan' : 'actual');
    const result = await this.call(`v2/sessions/${kind}/${day.date}`, 'PUT', day, {
      'If-Match': String(dailyRevision.parse(revision)),
    });
    const saved = kind === 'plans' ? planV2.parse(result.day) : actualsV2.parse(result.day);
    const savedRevision = existingRevision.parse(result.revision);
    if (saved.date !== day.date) throw new PublicError('Unexpected versioned session date.');
    return { day: saved, revision: savedRevision };
  }
  async importSession(date: string, session: z.infer<typeof actualSessionV2>) {
    await this.requireSessionWriteAccess('import');
    const result = await this.call('v2/sessions/actuals/import', 'POST', { date, session });
    const day = actualsV2.parse(result.day);
    const revision = existingRevision.parse(result.revision);
    const imported = z.boolean().parse(result.imported);
    if (day.date !== date) throw new PublicError('Unexpected imported session date.');
    return { day, revision, imported };
  }
  async setSessionWorkoutLink(
    date: string,
    sessionId: string,
    link: z.infer<typeof workoutLinkV2> | null,
    revision: number,
  ) {
    await this.requireSessionWriteAccess('workout_link');
    const result = await this.call(
      `v2/sessions/plans/${date}/sessions/${encodeURIComponent(sessionId)}/workout-link`,
      'PUT',
      { link },
      { 'If-Match': String(existingRevision.parse(revision)) },
    );
    const day = planV2.parse(result.day);
    if (day.date !== date) throw new PublicError('Unexpected linked plan date.');
    return {
      day,
      revision: existingRevision.parse(result.revision),
      warning: 'This only changes the link; external events are not modified.',
    };
  }
  async previewSessionMove(
    date: string,
    destination: string,
    revision: number,
    targetRevision: number,
    swap: boolean,
  ) {
    const result = await this.call(
      `v2/sessions/plans/${date}/move-preview`,
      'POST',
      { destination, targetRevision: dailyRevision.parse(targetRevision), swap },
      { 'If-Match': String(existingRevision.parse(revision)) },
    );
    return {
      affectedLinks: z.array(affectedLinkV2).parse(result.affectedLinks),
      warning: z.string().parse(result.warning),
    };
  }
  async moveSessionPlan(
    date: string,
    destination: string,
    revision: number,
    targetRevision: number,
    swap: boolean,
    affectedLinks: z.infer<typeof affectedLinkV2>[],
  ) {
    await this.requireSessionWriteAccess('move');
    const result = await this.call(
      `v2/sessions/plans/${date}/move`,
      'POST',
      { destination, targetRevision: dailyRevision.parse(targetRevision), swap, affectedLinks },
      { 'If-Match': String(existingRevision.parse(revision)) },
    );
    const day = planV2.parse(result.day);
    const swappedDay = planV2.nullable().parse(result.swappedDay);
    const swappedRevision = existingRevision.nullable().parse(result.swappedRevision);
    if (
      day.date !== destination ||
      !!swappedDay !== swap ||
      (swappedDay && swappedDay.date !== date) ||
      !!swappedDay !== (swappedRevision !== null)
    )
      throw new PublicError('Unexpected moved session response.');
    return {
      day,
      revision: existingRevision.parse(result.revision),
      swappedDay,
      swappedRevision,
      affectedLinks: z.array(affectedLinkV2).parse(result.affectedLinks),
      warning: 'External events and actual sessions were not moved or changed.',
    };
  }
  async getPlan(date: string) {
    const result = await this.call('daily-plans/' + date);
    const plan = result.plan === null ? null : parseDailyPlan(result.plan);
    const revision = dailyRevision.parse(result.revision);
    if (plan && plan.date !== date) throw new PublicError('Unexpected plan date.');
    if (!!plan !== revision > 0) throw new PublicError('Inconsistent daily plan revision.');
    return { date, plan, revision, has_plan: !!plan };
  }
  async listPlans(from: string, to: string) {
    if (Date.parse(to) - Date.parse(from) >= 366 * 86400000)
      throw new PublicError('Select at most 366 days.');
    const result = await this.call('daily-plans?' + new URLSearchParams({ from, to }));
    const items = z.array(z.unknown()).parse(result.items).map(parseDailyPlan);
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
    const plan = parseDailyPlan(result.plan);
    const savedRevision = existingRevision.parse(result.revision);
    const swappedPlan = result.swappedPlan === null ? null : parseDailyPlan(result.swappedPlan);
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
  async actualsState(date: string) {
    const query = new URLSearchParams({ from: date, to: date, limit: '2', offset: '0' });
    const result = page.parse(await this.call('actuals?' + query));
    if (result.actuals_write_version !== 2)
      throw new PublicError(
        'Revision-checked training updates require the updated MetricCore backend.',
      );
    if (result.items.length > 1 || result.pagination.hasMore)
      throw new PublicError('The date has multiple records. Review the records before editing.');
    const item = result.items[0] ?? null;
    if (item && !item.revision)
      throw new PublicError(
        'The training record has no valid revision and cannot be safely edited.',
      );
    return { date, item, revision: item?.revision ?? '0' };
  }
  async write(date: string, patch: z.infer<typeof changes>, revision: string, append = false) {
    actualRevision.parse(revision);
    await this.actualsState(date);
    const result = z
      .object({
        date: z.iso.date(),
        id: z.int(),
        before: object,
        after: object,
        revision: actualRevision,
      })
      .parse(
        await this.call(
          'actuals/by-date/' + date,
          'PATCH',
          { changes: patch, append },
          { 'If-Match': `"${revision}"` },
        ),
      );
    if (result.date !== date) throw new PublicError('Unexpected updated training date.');
    return result;
  }
}
