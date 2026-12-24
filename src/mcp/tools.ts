import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PublicError } from '../config.js';
import { identifier, importedRide } from '../adapters/intervals.js';
import { changes, gymSet } from '../adapters/metriccore.js';
import { adapter as strava } from '../adapters/strava.js';
import { adapter as zwift } from '../adapters/zwiftUnofficial.js';
import { dailyPlan } from '../engine/dailyPlan.js';
import { workout } from '../engine/workout.js';
import { serialize, type Context } from './context.js';

const date = z.iso.date();
const range = { from: date, to: date };
const id = z.union([identifier, z.int().positive()]);
type Result = Record<string, unknown>;
function summary(name: string, result: Result) {
  const count = Array.isArray(result.items) ? result.items.length + ' items.' : '';
  const fields = [
    'date',
    'status',
    'plan_id',
    'version',
    'has_plan',
    'has_actuals',
    'duration_sec',
    'IF',
    'TSS',
    'uri',
    'event_id',
    'hint',
    'reference_ftp',
    'working_ftp',
    'factor',
    'warning',
    'reminder',
    'deleted',
    'id',
    'ftp_target',
    'failed',
    'skipped',
  ];
  const values = fields
    .filter((k) => result[k] !== undefined && result[k] !== null)
    .map((k) => k + '=' + JSON.stringify(result[k]))
    .join(' ');
  return [name, count, values || (!count ? 'Completed.' : '')].filter(Boolean).join(' ');
}
export function tools(server: McpServer, { api, metric, planner, today, c, sub }: Context) {
  function add<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    run: (input: z.output<z.ZodObject<S>>) => Promise<Result> | Result,
    mode: 'read' | 'local' | 'write' | 'append' | 'delete' = 'read',
  ) {
    const read = mode === 'read' || mode === 'local';
    const schema = z.strictObject(shape);
    server.registerTool(
      name,
      {
        description,
        inputSchema: schema,
        annotations: {
          readOnlyHint: read,
          openWorldHint: mode !== 'local',
          destructiveHint:
            mode === 'delete' ||
            name === 'save_masterplan' ||
            name === 'save_daily_plan' ||
            name === 'log_write' ||
            name === 'athlete_set_ftp',
          idempotentHint: mode !== 'append',
        },
      },
      async (raw: unknown) => {
        try {
          const input = schema.parse(raw);
          if (
            'from' in input &&
            'to' in input &&
            typeof input.from === 'string' &&
            typeof input.to === 'string' &&
            input.from > input.to
          )
            throw new PublicError('Start date must not follow end date.');
          const result = read ? await run(input) : await serialize(sub, async () => run(input));
          return {
            structuredContent: result,
            content: [{ type: 'text' as const, text: summary(name, result) }],
          };
        } catch (e) {
          const text =
            e instanceof PublicError
              ? e.message
              : e instanceof z.ZodError
                ? 'Invalid data at ' +
                  e.issues
                    .map((i) => i.path.join('.') + ' ' + i.message)
                    .join(', ')
                    .slice(0, 400)
                : 'Operation failed. Check service availability and credentials.';
          return {
            isError: true,
            structuredContent: { error: text },
            content: [{ type: 'text' as const, text }],
          };
        }
      },
    );
  }
  add(
    'workout_build',
    'Validate a cycling workout in FTP fractions (no heart-rate targets), calculate duration, IF and TSS, and generate downloadable ZWO XML.',
    workout.shape,
    (x) => planner.build(workout.parse(x)),
    'write',
  );
  add(
    'workout_schedule',
    'Schedule a saved or inline workout on Intervals or prepare a local ZWO download. Supply exactly one of workout_id and workout.',
    {
      workout_id: identifier.optional(),
      workout: workout.optional(),
      date: date.default(today),
      target: z.enum(['intervals', 'local']).default('intervals'),
      rescale: z.boolean().default(true),
    },
    async (x) => {
      if (!!x.workout === !!x.workout_id)
        throw new PublicError('Supply exactly one workout or workout_id.');
      const original = x.workout ?? (await planner.read(x.workout_id!)).original;
      return planner.schedule(original, x.date, x.target, x.rescale);
    },
    'write',
  );
  add('workout_list', 'List planned workouts in an inclusive date range.', range, async (x) => ({
    items: await api.events(x),
  }));
  add(
    'workout_delete',
    'Delete one workout by its Intervals event ID.',
    { event_id: z.int().positive() },
    (x) => planner.remove(x.event_id),
    'delete',
  );
  add(
    'activity_list',
    'List cycling activities in a date range. Optionally select an activity type such as VirtualRide.',
    { ...range, type: z.string().optional() },
    async (x) => ({ items: await api.activities(x, x.type) }),
  );
  add(
    'activity_get',
    'Read activity summary and laps or intervals.',
    { activity_id: identifier },
    async (x) => ({
      activity: await api.activity(x.activity_id),
      intervals: await api.laps(x.activity_id),
    }),
  );
  add(
    'activity_streams',
    'Read time series. Use stride to keep every Nth sample.',
    {
      activity_id: identifier,
      types: z
        .array(z.enum(['watts', 'heartrate', 'cadence', 'time']))
        .min(1)
        .max(4)
        .default(['watts', 'heartrate', 'cadence']),
      stride: z.int().positive().default(1),
    },
    async (x) => ({ items: await api.streams(x.activity_id, x.types, x.stride), stride: x.stride }),
  );
  add(
    'activity_compare',
    'Compare power, normalized power, heart rate, watts per bpm and decoupling for two or more rides or intervals.',
    {
      items: z
        .array(z.strictObject({ activity_id: identifier, interval_id: id.optional() }))
        .min(2)
        .max(20),
    },
    async (x) => ({
      items: await Promise.all(
        x.items.map((i) => api.compare(i.activity_id, i.interval_id?.toString())),
      ),
    }),
  );
  add('training_load', 'Read daily CTL, ATL and form (CTL minus ATL).', range, async (x) => ({
    items: await api.load(x),
  }));
  add(
    'athlete_profile',
    'Read cycling FTP, weight, zones and per-user working FTP settings.',
    {},
    () => planner.profile(),
  );
  add(
    'athlete_set_ftp',
    'Set local working FTP or change reference FTP on Intervals. Optionally rescale server-created future workouts.',
    {
      ftp_w: z.int().positive(),
      kind: z.enum(['work', 'reference']),
      reschedule_future: z.boolean().default(false),
    },
    (x) => planner.update(x.kind, x.ftp_w, x.reschedule_future, today),
    'write',
  );
  const revision = z.int().min(1).max(2147483647);
  add(
    'get_masterplan',
    'Read the selected strategic plan as Markdown. Optionally select a section such as strategy, goals, or training.macrocycle and a historical version.',
    { section: z.string().min(1).max(128).optional(), version: revision.optional() },
    ({ section, version }) => metric.masterplan(section, version),
  );
  add(
    'save_masterplan',
    'Publish a new revision of the selected strategic plan. Read get_masterplan first and pass its plan_id and version as expected_version. Optionally pass the next version. Preserve omitted sections; each submitted fenced JSON section replaces its field. Free Markdown updates strategy. Changes feed the training dashboard.',
    {
      plan_id: z.string().min(1).max(256),
      expected_version: revision.max(2147483646),
      version: revision.min(2).optional(),
      markdown: z.string().min(1).max(262144),
    },
    (input) => metric.saveMasterplan(input),
    'write',
  );
  add(
    'get_masterplan_history',
    'List revision numbers and timestamps for the selected masterplan, newest first. Retrieve a previous revision with get_masterplan.',
    {
      limit: z.int().min(1).max(100).default(30),
      offset: z.int().min(0).max(999999999).default(0),
    },
    ({ limit, offset }) => metric.masterplanHistory(limit, offset),
  );
  add(
    'save_daily_plan',
    'Create or fully replace one DAY_PLAN v1 in MetricCore. Each gym.targets entry must contain one set type; split top and backoff sets into separate entries. Does not change actuals or schedule workouts. Read the current plan before updating.',
    { plan: dailyPlan },
    ({ plan }) => metric.savePlan(plan),
    'write',
  );
  add(
    'get_daily_plan',
    'Read a saved MetricCore plan for a date. Returns null when absent.',
    { date: date.default(today) },
    ({ date }) => metric.getPlan(date),
  );
  add(
    'list_daily_plans',
    'Read saved MetricCore plans in chronological order over an inclusive range of up to 366 days.',
    range,
    ({ from, to }) => metric.listPlans(from, to),
  );
  add(
    'compare_daily_plan',
    'Compare a saved plan with recorded gym sets, ride, macros and supplements. Deltas are actual minus target. Missing values are null.',
    { date: date.default(today) },
    ({ date }) => metric.comparePlan(date),
  );
  add(
    'log_list',
    'List MetricCore training days with gym, ride, sleep and nutrition data, newest first.',
    {
      from: date.optional(),
      to: date.optional(),
      limit: z.int().min(1).max(100).default(30),
      offset: z.int().min(0).default(0),
    },
    async (x) => ({ items: await metric.list(x) }),
  );
  add(
    'log_write',
    'Merge reported actuals into a training day. Before saving a daily plan, use this tool to record reported sleep_h, stress, morning_check (energy, soreness, discomfort), and morning_weight_kg if measured. Send only fields that should change. Explicit arrays replace existing arrays. Use gym_append_sets for additional sets. Optionally import a cycling activity.',
    { date, changes: changes.default({}), ride_from_activity_id: identifier.optional() },
    async (x) => {
      if (!x.ride_from_activity_id && !Object.keys(x.changes).length)
        throw new PublicError('Provide changes or an activity.');
      const patch = x.ride_from_activity_id
        ? {
            ...x.changes,
            ride: {
              ...importedRide(await api.activity(x.ride_from_activity_id)),
              ...x.changes.ride,
            },
          }
        : x.changes;
      return metric.write(x.date, patch);
    },
    'write',
  );
  add(
    'gym_get',
    'Read gym session, sets, volume and notes for one training day.',
    { date: date.default(today) },
    async (x) => ({ date: x.date, gym: (await metric.day(x.date))?.data.gym ?? null }),
  );
  add(
    'gym_append_sets',
    'Append new strength training sets to a day without replacing previous sets. Repeating this call adds duplicates.',
    {
      date: date.default(today),
      sets: z.array(gymSet).min(1),
      session_type: z.string().optional(),
      done: z.boolean().default(true),
    },
    ({ date, ...gym }) => metric.write(date, { gym }, true),
    'append',
  );
  add(
    'weight_series',
    'Read morning weights through the end date.',
    {
      end: date.default(today),
      days: z.union([z.literal('all'), z.literal(0), z.int().min(7).max(180)]).default(30),
    },
    (x) => metric.weight(x.end, x.days),
  );
  add('nutrition_summary', 'Read daily nutrition and seven-day averages.', { date }, (x) =>
    metric.nutrition(x.date),
  );
  add(
    'body_measurements',
    'Read one measurement date or recent body measurements.',
    { date: date.optional() },
    (x) => metric.measurements(x.date),
  );
  add(
    'coach_dashboard',
    'Read training goals, phase and the FTP target.',
    { date: date.default(today) },
    async (x) => {
      const dashboard = await metric.dashboard(x.date);
      return {
        ...dashboard,
        ftp_target: z.object({ ftp_target: z.number().nullable() }).parse(dashboard.snapshot)
          .ftp_target,
      };
    },
  );
  if (c.ZWIFT_UNOFFICIAL)
    add('events_search', 'Search Zwift events (not implemented).', {}, async () => ({
      items: await zwift.search(),
    }));
  if (c.STRAVA_ENABLED)
    add('strava_search', 'Search Strava activities (not implemented).', {}, async () => ({
      items: await strava.search(),
    }));
}
