import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { it, expect, vi } from 'vitest';
import nock from 'nock';
import { Intervals } from '../src/adapters/intervals.js';
import { MetricCore } from '../src/adapters/metriccore.js';
import { hash } from '../src/store/db.js';
import { actualsV2, actualSessionV2, planV2 } from '../src/engine/sessionV2.js';
import { workout as workoutSchema } from '../src/engine/workout.js';
import { zwo } from '../src/engine/zwo.js';
import { Planner } from '../src/mcp/planner.js';
import { tools } from '../src/mcp/tools.js';
import { config } from './config.js';

const legacyDate = '2026-03-09';
const cutoverDate = '2026-03-10';
const defaultV2Date = '2026-03-08';
const existingV1Date = '2026-03-12';
const existingV2Date = '2026-03-13';
const token = 'synthetic';
const authorization = { authorization: `Bearer ${token}` };
const v1Plan = JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8')) as Record<
  string,
  unknown
>;
v1Plan.date = legacyDate;
const v1PlanAfterCutover = { ...v1Plan, date: cutoverDate };
const existingV1Plan = { ...v1Plan, date: existingV1Date };
const updatedExistingV1Plan = { ...existingV1Plan, plan_notes: 'Edited after cutover' };
const workout = workoutSchema.parse({
  name: 'Synthetic steady ride',
  steps: [{ type: 'steady', sec: 60, power: 0.6 }],
});
const workoutId = hash(JSON.stringify(['synthetic', workout, zwo(workout)]));
const v2WorkoutPlan = {
  version: 'DAY_PLAN v2',
  date: cutoverDate,
  status: 'planned',
  sessions: [
    {
      session_id: 'strength',
      sport: 'strength',
      exercises: [],
    },
  ],
};
const defaultV2PreCutoverPlan = { ...v2WorkoutPlan, date: defaultV2Date };
const linkedV2WorkoutPlan = {
  ...v2WorkoutPlan,
  sessions: [{ ...v2WorkoutPlan.sessions[0], workout_link: { workout_id: workoutId } }],
};
const existingV2Plan = { ...v2WorkoutPlan, date: existingV2Date };

it('validates v2 measured RPE while preserving other measurements', () => {
  const session = { session_id: 'actual-strength', sport: 'strength', sets: [] };
  for (const RPE of [0, 5.5, 10]) {
    const measured = { RPE, extra: { value: 42 } };
    expect(actualSessionV2.parse({ ...session, measured }).measured).toEqual(measured);
  }
  expect(actualSessionV2.parse({ ...session, measured: null }).measured).toBeNull();
  expect(actualSessionV2.parse(session).measured).toBeUndefined();
  for (const RPE of [-1, 11, '5']) {
    expect(actualSessionV2.safeParse({ ...session, measured: { RPE } }).success).toBe(false);
  }
});

it('validates optional RIR bounds on actual sets only', () => {
  const set = { set_id: 'set-1', recorded_name: 'Synthetic press', rir: 4 };
  const session = { session_id: 'strength', sport: 'strength', sets: [set] };
  for (const flag of [true, false]) {
    expect(
      actualSessionV2.parse({ ...session, sets: [{ ...set, rir_at_least: flag }] }).sets[0],
    ).toEqual({ ...set, rir_at_least: flag });
    for (const rir of [null, undefined]) {
      const result = actualSessionV2.safeParse({
        ...session,
        sets: [{ ...set, rir, rir_at_least: flag }],
      });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.message).toContain('requires a numeric rir');
    }
  }
  expect(actualSessionV2.parse(session).sets[0]).toEqual(set);
  expect(
    actualSessionV2.parse({ ...session, sets: [{ ...set, rir: null }] }).sets[0]?.rir,
  ).toBeNull();
  expect(
    planV2.safeParse({
      ...v2WorkoutPlan,
      sessions: [
        {
          ...v2WorkoutPlan.sessions[0],
          exercises: [
            {
              recorded_name: 'Synthetic press',
              sets: [{ type: 'working', count: 1, rir: 4, rir_at_least: true }],
            },
          ],
        },
      ],
    }).success,
  ).toBe(false);
});

it('round-trips bounded RIR and clears only copied flags when RIR changes', async () => {
  let day = actualsV2.parse({
    version: 'DAILY_ACTUALS v2',
    date: cutoverDate,
    sessions: [
      {
        session_id: 'strength',
        sport: 'strength',
        sets: [
          { set_id: 'bounded', recorded_name: 'Synthetic press', rir: 4, rir_at_least: true },
          { set_id: 'exact', recorded_name: 'Synthetic row', rir: 4, rir_at_least: false },
          { set_id: 'older', recorded_name: 'Synthetic squat', rir: 4 },
        ],
      },
    ],
  });
  let revision = 1;
  const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => token);
  const api = new Intervals(metric);
  const server = new McpServer({ name: 'synthetic', version: '1' });
  tools(server, {
    metric,
    api,
    planner: new Planner('synthetic', api, metric),
    today: cutoverDate,
    c: config,
    sub: 'synthetic',
  });
  const client = new Client({ name: 'synthetic', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const scope = nock(config.METRICCORE_BASE_URL, { reqheaders: authorization })
    .persist()
    .get('/api/v2/sessions/capabilities')
    .reply(200, {
      versions: ['DAILY_ACTUALS v2'],
      import_idempotency: true,
      cutover_date: cutoverDate,
      default_format: 'v2',
      write_operations: { actual: 'approved', import: 'approved' },
    })
    .get('/api/v2/sessions/timeline')
    .query(true)
    .reply(() => [
      200,
      {
        kind: 'actual',
        items: [{ source: 'v2', date: cutoverDate, legacy_id: null, revision, data: day }],
        pagination: { limit: 2, offset: 0, total: 1, hasMore: false, nextOffset: null },
      },
    ])
    .get(`/api/v2/sessions/actuals/${cutoverDate}`)
    .reply(() => [200, { day, revision }])
    .put(`/api/v2/sessions/actuals/${cutoverDate}`)
    .matchHeader('if-match', (value) => value === String(revision))
    .reply(async (request: Request) => {
      day = actualsV2.parse(await request.json());
      revision++;
      return [200, { day, revision }];
    })
    .post('/api/v2/sessions/actuals/import')
    .reply(async (request: Request) => {
      const imported = (await request.json()) as { session: unknown };
      return [
        200,
        {
          day: { ...day, sessions: [actualSessionV2.parse(imported.session)] },
          revision,
          imported: true,
        },
      ];
    });
  try {
    nock.disableNetConnect();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const listed = (await client.listTools()).tools;
    expect(listed.find((tool) => tool.name === 'save_actuals_v2')?.description).toContain(
      'explicit_rir_flag_set_ids',
    );
    const invalid = structuredClone(day);
    invalid.sessions[0]!.sets[0]!.rir = null;
    const invalidResult = await client.callTool({
      name: 'save_actuals_v2',
      arguments: { actuals: invalid, revision },
    });
    expect(invalidResult.isError).toBe(true);
    expect(invalidResult.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining('requires a numeric rir') }),
      ]),
    );
    const read = await client.callTool({
      name: 'get_actuals_v2',
      arguments: { date: cutoverDate },
    });
    expect(read.structuredContent).toMatchObject({ day });
    expect(read.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: 'Set bounded: RIR 4+' })]),
    );
    const timeline = await client.callTool({
      name: 'get_session_timeline_v2',
      arguments: { kind: 'actual', from: cutoverDate, to: cutoverDate, limit: 2, offset: 0 },
    });
    expect(timeline.structuredContent).toMatchObject({ items: [{ data: day }] });
    expect(await metric.importSession(cutoverDate, day.sessions[0]!)).toMatchObject({
      day: { sessions: [{ sets: day.sessions[0]?.sets }] },
    });
    const imported = await client.callTool({
      name: 'import_activity_v2',
      arguments: { date: cutoverDate, session: day.sessions[0] },
    });
    expect(imported.structuredContent).toMatchObject({
      day: { sessions: [{ sets: day.sessions[0]?.sets }] },
    });

    const unrelated = structuredClone(day);
    unrelated.notes = 'Only notes changed';
    const saved = await client.callTool({
      name: 'save_actuals_v2',
      arguments: { actuals: unrelated, revision },
    });
    expect(saved.isError).not.toBe(true);
    expect(day.sessions[0]?.sets).toEqual(unrelated.sessions[0]?.sets);

    const changed = structuredClone(day);
    changed.sessions[0]!.sets[0]!.rir = 3;
    const changedResult = await client.callTool({
      name: 'save_actuals_v2',
      arguments: { actuals: changed, revision },
    });
    expect(changedResult.isError).not.toBe(true);
    expect(day.sessions[0]?.sets[0]).toEqual({
      set_id: 'bounded',
      recorded_name: 'Synthetic press',
      rir: 3,
    });
    expect(day.sessions[0]?.sets[1]?.rir_at_least).toBe(false);
    expect(day.sessions[0]?.sets[2]).not.toHaveProperty('rir_at_least');

    const explicitlyBounded = structuredClone(day);
    explicitlyBounded.sessions[0]!.sets[0]!.rir = 2;
    explicitlyBounded.sessions[0]!.sets[0]!.rir_at_least = true;
    const explicitResult = await client.callTool({
      name: 'save_actuals_v2',
      arguments: { actuals: explicitlyBounded, revision, explicit_rir_flag_set_ids: ['bounded'] },
    });
    expect(explicitResult.isError).not.toBe(true);
    expect(day.sessions[0]?.sets[0]).toMatchObject({ rir: 2, rir_at_least: true });

    const stale = await client.callTool({
      name: 'save_actuals_v2',
      arguments: { actuals: explicitlyBounded, revision: revision - 1 },
    });
    expect(stale.structuredContent).toMatchObject({ error: expect.stringContaining('changed') });
    expect(revision).toBe(4);
    const invalidExplicit = await client.callTool({
      name: 'save_actuals_v2',
      arguments: { actuals: explicitlyBounded, revision, explicit_rir_flag_set_ids: ['missing'] },
    });
    expect(invalidExplicit.structuredContent).toMatchObject({
      error: expect.stringContaining('must identify a set'),
    });
    expect(revision).toBe(4);
    const changedExact = structuredClone(day);
    changedExact.sessions[0]!.sets[1]!.rir = 3;
    const changedExactResult = await client.callTool({
      name: 'save_actuals_v2',
      arguments: { actuals: changedExact, revision },
    });
    expect(changedExactResult.isError).not.toBe(true);
    expect(day.sessions[0]?.sets[1]).toEqual({
      set_id: 'exact',
      recorded_name: 'Synthetic row',
      rir: 3,
    });
    const explicitFalse = structuredClone(day);
    explicitFalse.sessions[0]!.sets[1]!.rir = 2;
    explicitFalse.sessions[0]!.sets[1]!.rir_at_least = false;
    const explicitFalseResult = await client.callTool({
      name: 'save_actuals_v2',
      arguments: { actuals: explicitFalse, revision, explicit_rir_flag_set_ids: ['exact'] },
    });
    expect(explicitFalseResult.isError).not.toBe(true);
    expect(day.sessions[0]?.sets[1]).toMatchObject({ rir: 2, rir_at_least: false });
  } finally {
    scope.persist(false);
    nock.cleanAll();
    nock.enableNetConnect();
    await client.close();
    await server.close();
  }
});

it('writes and reads a structured gym RPE without replacing existing sets', async () => {
  const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => token);
  const api = new Intervals(metric);
  const server = new McpServer({ name: 'synthetic', version: '1' });
  tools(server, {
    metric,
    api,
    planner: new Planner('synthetic', api, metric),
    today: legacyDate,
    c: config,
    sub: 'synthetic',
  });
  const client = new Client({ name: 'synthetic', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const revision = 'a'.repeat(64);
  const nextRevision = 'b'.repeat(64);
  const gym = {
    done: true,
    session_type: 'strength',
    sets: [{ exercise: 'Squat', reps: 8, load: 60 }],
  };
  const before = { date: legacyDate, gym };
  const after = { ...before, gym: { ...gym, RPE: 5.5 } };
  const page = (data: object, version: string) => ({
    actuals_write_version: 2,
    items: [{ id: 42, date: legacyDate, data, revision: version }],
    pagination: { hasMore: false, nextOffset: null },
  });
  const scope = nock(config.METRICCORE_BASE_URL, { reqheaders: authorization })
    .get('/api/v2/sessions/capabilities')
    .reply(200, {
      versions: ['DAY_PLAN v2'],
      import_idempotency: true,
      cutover_date: cutoverDate,
      default_format: 'v1',
    })
    .get('/api/v2/sessions/timeline')
    .query({ kind: 'actual', from: legacyDate, to: legacyDate, limit: '2', offset: '0' })
    .reply(200, {
      kind: 'actual',
      items: [],
      pagination: { limit: 2, offset: 0, total: 0, hasMore: false, nextOffset: null },
    })
    .get('/api/actuals')
    .query({ from: legacyDate, to: legacyDate, limit: '2', offset: '0' })
    .reply(200, page(before, revision))
    .patch(`/api/actuals/by-date/${legacyDate}`, { changes: { gym: { RPE: 5.5 } }, append: false })
    .matchHeader('if-match', `"${revision}"`)
    .reply(200, {
      date: legacyDate,
      id: 42,
      before: { gym: { RPE: null } },
      after: { gym: { RPE: 5.5 } },
      revision: nextRevision,
    })
    .get('/api/actuals')
    .query({ from: legacyDate, to: legacyDate, limit: '2', offset: '0' })
    .reply(200, page(after, nextRevision));
  try {
    nock.disableNetConnect();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const saved = await client.callTool({
      name: 'log_write',
      arguments: { date: legacyDate, revision, changes: { gym: { RPE: 5.5 } } },
    });
    expect(saved.structuredContent).toMatchObject({ after: { gym: { RPE: 5.5 } } });
    const readback = await client.callTool({ name: 'log_get', arguments: { date: legacyDate } });
    expect(readback.structuredContent).toMatchObject({
      item: { data: after },
      revision: nextRevision,
    });
    for (const invalid of [-1, 10.1]) {
      const result = await client.callTool({
        name: 'log_write',
        arguments: { date: legacyDate, revision, changes: { gym: { RPE: invalid } } },
      });
      expect(result.isError).toBe(true);
    }
    scope.done();
  } finally {
    nock.enableNetConnect();
    await client.close();
    await server.close();
  }
});

it('fails closed when default_format is present but cutover_date is omitted', async () => {
  const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => token);
  const providerDelete = vi.spyOn(metric, 'deleteSessionWorkout');
  const api = new Intervals(metric);
  const providerSchedule = vi.spyOn(api, 'schedule');
  const server = new McpServer({ name: 'synthetic', version: '1' });
  tools(server, {
    metric,
    api,
    planner: new Planner('synthetic', api, metric),
    today: legacyDate,
    c: config,
    sub: 'synthetic',
  });
  const client = new Client({ name: 'synthetic', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const scope = nock(config.METRICCORE_BASE_URL, { reqheaders: authorization })
    .get('/api/v2/sessions/capabilities')
    .reply(200, {
      versions: ['DAY_PLAN v2'],
      import_idempotency: true,
      default_format: 'v1',
    })
    .get('/api/v2/sessions/capabilities')
    .reply(200, {
      versions: ['DAY_PLAN v2'],
      import_idempotency: true,
      default_format: 'v1',
    })
    .get('/api/v2/sessions/capabilities')
    .reply(200, {
      versions: ['DAY_PLAN v2'],
      import_idempotency: true,
      cutover_date: cutoverDate,
    })
    .get('/api/v2/sessions/capabilities')
    .reply(200, {
      versions: ['DAY_PLAN v2'],
      import_idempotency: true,
      default_format: 'v1',
    })
    .get('/api/v2/sessions/timeline')
    .query({ kind: 'plan', from: legacyDate, to: legacyDate, limit: '2', offset: '0' })
    .reply(200, {
      kind: 'plan',
      items: [],
      pagination: { limit: 2, offset: 0, total: 0, hasMore: false, nextOffset: null },
    })
    .get('/api/v2/sessions/timeline')
    .query({ kind: 'plan', from: defaultV2Date, to: defaultV2Date, limit: '2', offset: '0' })
    .reply(200, {
      kind: 'plan',
      items: [],
      pagination: { limit: 2, offset: 0, total: 0, hasMore: false, nextOffset: null },
    });

  try {
    nock.disableNetConnect();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const rejectedNewPlan = await client.callTool({
      name: 'save_daily_plan',
      arguments: { plan: v1Plan, revision: 0 },
    });
    expect(rejectedNewPlan.structuredContent).toMatchObject({
      error: expect.stringContaining('Both cutover_date and default_format are required'),
    });

    const rejectedProviderWrite = await client.callTool({
      name: 'workout_schedule',
      arguments: { workout, date: legacyDate, target: 'intervals', rescale: false },
    });
    expect(rejectedProviderWrite.structuredContent).toMatchObject({
      error: expect.stringContaining('Both cutover_date and default_format are required'),
    });
    expect(providerSchedule).not.toHaveBeenCalled();

    const rejectedNewV2Plan = await client.callTool({
      name: 'save_plan_v2',
      arguments: { plan: defaultV2PreCutoverPlan, revision: 0 },
    });
    expect(rejectedNewV2Plan.structuredContent).toMatchObject({
      error: expect.stringContaining('Both cutover_date and default_format are required'),
    });

    const rejectedProviderDelete = await client.callTool({
      name: 'delete_session_workout_v2',
      arguments: {
        date: legacyDate,
        session_id: 'strength',
        revision: 1,
        athlete_id: 'synthetic-athlete',
        uid: 'synthetic-uid',
        event_id: 42,
        reviewed_operation: null,
        confirmed: true,
      },
    });
    expect(rejectedProviderDelete.structuredContent).toMatchObject({
      error: expect.stringContaining('Both cutover_date and default_format are required'),
    });
    expect(providerDelete).not.toHaveBeenCalled();
    scope.done();
  } finally {
    nock.enableNetConnect();
    await client.close();
    await server.close();
  }
});

it('routes approved v1/v2 day writes and blocks unsafe Intervals scheduling across cutover', async () => {
  const runProviderGuardScenario = async () => {
    const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => token);
    const api = new Intervals(metric);
    const providerSchedule = vi.spyOn(api, 'schedule');
    const server = new McpServer({ name: 'synthetic', version: '1' });
    tools(server, {
      metric,
      api,
      planner: new Planner('synthetic', api, metric),
      today: legacyDate,
      c: config,
      sub: 'synthetic',
    });
    const client = new Client({ name: 'synthetic', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const legacyUid = `zwift-mcp-${hash(JSON.stringify(['synthetic', legacyDate, workout]))}`;
    const existingV1Uid = `zwift-mcp-${hash(JSON.stringify(['synthetic', existingV1Date, workout]))}`;
    const historyStart = new Date(`${existingV1Date}T00:00:00Z`);
    historyStart.setUTCDate(historyStart.getUTCDate() - 180);
    const historyFrom = historyStart.toISOString().slice(0, 10);
    const scope = nock(config.METRICCORE_BASE_URL, { reqheaders: authorization })
      .get('/api/v2/sessions/capabilities')
      .times(2)
      .reply(200, {
        versions: ['DAY_PLAN v2'],
        import_idempotency: true,
        cutover_date: cutoverDate,
        default_format: 'v1',
      })
      .get('/api/v2/sessions/capabilities')
      .reply(200, {
        versions: ['DAY_PLAN v2'],
        import_idempotency: true,
        cutover_date: cutoverDate,
        default_format: 'v2',
      })
      .get('/api/v2/sessions/capabilities')
      .reply(200, {
        versions: ['DAY_PLAN v2'],
        import_idempotency: true,
        cutover_date: cutoverDate,
        default_format: 'v1',
      })
      .get('/api/v2/sessions/capabilities')
      .reply(200, {
        versions: ['DAY_PLAN v2'],
        import_idempotency: true,
        default_format: 'v1',
      })
      .get('/api/v2/sessions/capabilities')
      .reply(200, {
        versions: ['DAY_PLAN v2'],
        import_idempotency: true,
        cutover_date: cutoverDate,
        default_format: 'v2',
      })
      .get('/api/v2/sessions/capabilities')
      .reply(200, {
        versions: ['DAY_PLAN v2'],
        import_idempotency: true,
        cutover_date: cutoverDate,
        default_format: 'v2',
      })
      .get('/api/v2/sessions/capabilities')
      .reply(200, {
        versions: ['DAY_PLAN v2'],
        import_idempotency: true,
        cutover_date: cutoverDate,
        default_format: 'v2',
        write_operations: { plan: 'approved' },
      })
      .get('/api/v2/sessions/capabilities')
      .reply(200, {
        versions: ['DAY_PLAN v2'],
        import_idempotency: true,
        cutover_date: null,
        default_format: 'v1',
      })
      .get('/api/v2/sessions/capabilities')
      .reply(200, {
        versions: ['DAY_PLAN v2'],
        import_idempotency: true,
        cutover_date: cutoverDate,
        default_format: 'v1',
      })
      .get('/api/v2/sessions/capabilities')
      .reply(200, {
        versions: ['DAY_PLAN v2'],
        import_idempotency: true,
        cutover_date: cutoverDate,
        default_format: 'v1',
      })
      .get('/api/v2/sessions/capabilities')
      .reply(200, {
        versions: ['DAY_PLAN v2'],
        import_idempotency: true,
        cutover_date: cutoverDate,
        default_format: 'v1',
      })
      .get('/api/v2/sessions/timeline')
      .query({ kind: 'plan', from: legacyDate, to: legacyDate, limit: '2', offset: '0' })
      .times(2)
      .reply(200, {
        kind: 'plan',
        items: [],
        pagination: { limit: 2, offset: 0, total: 0, hasMore: false, nextOffset: null },
      })
      .get('/api/v2/sessions/timeline')
      .query({ kind: 'plan', from: cutoverDate, to: cutoverDate, limit: '2', offset: '0' })
      .times(2)
      .reply(200, {
        kind: 'plan',
        items: [],
        pagination: { limit: 2, offset: 0, total: 0, hasMore: false, nextOffset: null },
      })
      .get('/api/v2/sessions/timeline')
      .query({
        kind: 'plan',
        from: defaultV2Date,
        to: defaultV2Date,
        limit: '2',
        offset: '0',
      })
      .times(2)
      .reply(200, {
        kind: 'plan',
        items: [],
        pagination: { limit: 2, offset: 0, total: 0, hasMore: false, nextOffset: null },
      })
      .get('/api/v2/sessions/timeline')
      .query({
        kind: 'plan',
        from: existingV1Date,
        to: existingV1Date,
        limit: '2',
        offset: '0',
      })
      .times(2)
      .reply(200, {
        kind: 'plan',
        items: [
          {
            source: 'legacy',
            date: existingV1Date,
            legacy_id: null,
            revision: 1,
            data: existingV1Plan,
          },
        ],
        pagination: { limit: 2, offset: 0, total: 1, hasMore: false, nextOffset: null },
      })
      .get('/api/v2/sessions/timeline')
      .query({
        kind: 'plan',
        from: existingV2Date,
        to: existingV2Date,
        limit: '2',
        offset: '0',
      })
      .reply(200, {
        kind: 'plan',
        items: [
          {
            source: 'v2',
            date: existingV2Date,
            legacy_id: null,
            revision: 1,
            data: existingV2Plan,
          },
        ],
        pagination: { limit: 2, offset: 0, total: 1, hasMore: false, nextOffset: null },
      })
      .put(
        `/api/planner/workouts/${workoutId}`,
        (body: { workout_id: string }) => body.workout_id === workoutId,
      )
      .times(3)
      .reply(200, { workout_id: workoutId })
      .get('/api/integrations/intervals/config')
      .times(3)
      .reply(200, { connected: true })
      .post('/api/integrations/intervals/events')
      .query({ upsert: 'true' })
      .reply(200, { id: 77 })
      .post('/api/integrations/intervals/events')
      .query({ upsert: 'true' })
      .reply(200, { id: 78 })
      .post('/api/integrations/intervals/events')
      .query({ upsert: 'true' })
      .reply(200, { id: 79 })
      .put(`/api/planner/scheduled-workouts/${legacyUid}`)
      .reply(200, {})
      .put(`/api/planner/scheduled-workouts/${existingV1Uid}`)
      .reply(200, {})
      .put(`/api/planner/scheduled-workouts/${legacyUid}`)
      .reply(200, {})
      .get(`/api/daily-plans/${existingV1Date}`)
      .times(2)
      .reply(200, { plan: existingV1Plan, revision: 1 })
      .get('/api/actuals')
      .query({ from: historyFrom, to: existingV1Date, limit: '100', offset: '0' })
      .reply(200, {
        actuals_write_version: 2,
        items: [],
        pagination: { hasMore: false, nextOffset: null },
      })
      .put(
        `/api/daily-plans/${existingV1Date}`,
        (body: unknown) => JSON.stringify(body) === JSON.stringify(updatedExistingV1Plan),
      )
      .matchHeader('if-match', '1')
      .reply(409, { error: 'Legacy day is read-only', code: 'SESSION_V2_REQUIRED' })
      .get(`/api/v2/sessions/plans/${defaultV2Date}`)
      .times(2)
      .reply(200, { day: null, revision: 0 })
      .put(
        `/api/v2/sessions/plans/${defaultV2Date}`,
        (body: unknown) => JSON.stringify(body) === JSON.stringify(defaultV2PreCutoverPlan),
      )
      .matchHeader('if-match', '0')
      .reply(200, { day: defaultV2PreCutoverPlan, revision: 1 });

    try {
      nock.disableNetConnect();
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      const listed = (await client.listTools()).tools;
      await client.callTool({ name: 'session_capabilities_v2', arguments: {} });
      expect(listed.find((tool) => tool.name === 'workout_schedule')?.description).toContain(
        'only after explicit user approval',
      );
      const approvedLegacySchedule = await client.callTool({
        name: 'workout_schedule',
        arguments: { workout, date: legacyDate, target: 'intervals', rescale: false },
      });
      expect(approvedLegacySchedule.structuredContent).toMatchObject({
        date: legacyDate,
        event_id: 77,
      });
      expect(providerSchedule).toHaveBeenCalledTimes(1);

      const postCutoverSchedule = await client.callTool({
        name: 'workout_schedule',
        arguments: { workout, date: cutoverDate, target: 'intervals', rescale: false },
      });
      expect(postCutoverSchedule.structuredContent).toMatchObject({
        error: expect.stringContaining('This date requires the v2 format'),
      });
      expect(providerSchedule).toHaveBeenCalledTimes(1);

      const rejectedV1Plan = await client.callTool({
        name: 'save_daily_plan',
        arguments: { plan: v1PlanAfterCutover, revision: 0 },
      });
      expect(rejectedV1Plan.structuredContent).toMatchObject({
        error: expect.stringContaining('requires a v2 plan'),
      });
      expect(providerSchedule).toHaveBeenCalledTimes(1);

      const missingCutoverSchedule = await client.callTool({
        name: 'workout_schedule',
        arguments: { workout, date: legacyDate, target: 'intervals', rescale: false },
      });
      expect(missingCutoverSchedule.structuredContent).toMatchObject({
        error: expect.stringContaining('Both cutover_date and default_format are required'),
      });
      expect(providerSchedule).toHaveBeenCalledTimes(1);

      const defaultV2Schedule = await client.callTool({
        name: 'workout_schedule',
        arguments: { workout, date: defaultV2Date, target: 'intervals', rescale: false },
      });
      expect(defaultV2Schedule.structuredContent).toMatchObject({
        error: expect.stringContaining('This date requires the v2 format'),
      });
      expect(providerSchedule).toHaveBeenCalledTimes(1);

      await client.callTool({ name: 'get_plan_v2', arguments: { date: defaultV2Date } });
      const defaultV2Proposal = await client.callTool({
        name: 'propose_plan_v2',
        arguments: {
          plan: defaultV2PreCutoverPlan,
          revision: 0,
          reason: 'Synthetic approval for a new default-v2 installation',
        },
      });
      expect(defaultV2Proposal.isError).not.toBe(true);
      const defaultV2Save = await client.callTool({
        name: 'save_plan_v2',
        arguments: { plan: defaultV2PreCutoverPlan, revision: 0 },
      });
      expect(defaultV2Save.structuredContent).toMatchObject({ revision: 1 });

      const defaultV1Schedule = await client.callTool({
        name: 'workout_schedule',
        arguments: { workout, date: legacyDate, target: 'intervals', rescale: false },
      });
      expect(defaultV1Schedule.structuredContent).toMatchObject({
        date: legacyDate,
        event_id: 78,
      });
      expect(providerSchedule).toHaveBeenCalledTimes(2);

      const existingV1Schedule = await client.callTool({
        name: 'workout_schedule',
        arguments: { workout, date: existingV1Date, target: 'intervals', rescale: false },
      });
      expect(existingV1Schedule.structuredContent).toMatchObject({
        date: existingV1Date,
        event_id: 79,
      });
      expect(providerSchedule).toHaveBeenCalledTimes(3);

      const existingV2Schedule = await client.callTool({
        name: 'workout_schedule',
        arguments: { workout, date: existingV2Date, target: 'intervals', rescale: false },
      });
      expect(existingV2Schedule.structuredContent).toMatchObject({
        error: expect.stringContaining('This date requires the v2 format'),
      });
      expect(providerSchedule).toHaveBeenCalledTimes(3);

      const currentExistingV1 = await client.callTool({
        name: 'get_daily_plan',
        arguments: { date: existingV1Date },
      });
      expect(currentExistingV1.structuredContent).toMatchObject({
        plan: existingV1Plan,
        revision: 1,
      });
      const existingV1Proposal = await client.callTool({
        name: 'propose_daily_plan',
        arguments: {
          plan: updatedExistingV1Plan,
          revision: 1,
          reason: 'Synthetic approved edit of a legacy plan after cutover',
        },
      });
      expect(existingV1Proposal.isError).not.toBe(true);
      const existingV1Save = await client.callTool({
        name: 'save_daily_plan',
        arguments: { plan: updatedExistingV1Plan, revision: 1 },
      });
      expect(existingV1Save.structuredContent).toMatchObject({
        error: expect.stringContaining('Existing v1 days are read-only and cannot be converted'),
      });

      scope.done();
    } finally {
      nock.enableNetConnect();
      await client.close();
      await server.close();
    }
  };
  const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => token);
  const api = new Intervals(metric);
  const server = new McpServer({ name: 'synthetic', version: '1' });
  tools(server, {
    metric,
    api,
    planner: new Planner('synthetic', api, metric),
    today: legacyDate,
    c: config,
    sub: 'synthetic',
  });
  const client = new Client({ name: 'synthetic', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const scope = nock(config.METRICCORE_BASE_URL, { reqheaders: authorization })
    .get('/api/v2/sessions/capabilities')
    .times(10)
    .reply(200, {
      versions: ['DAY_PLAN v2', 'DAILY_ACTUALS v2'],
      import_idempotency: true,
      cutover_date: cutoverDate,
      default_format: 'v1',
      write_operations: {
        plan: 'approved',
        actual: 'approved',
        workout_link: 'approved',
        workout_sync: 'approved',
      },
    })
    .get('/api/v2/sessions/timeline')
    .query({ kind: 'plan', from: legacyDate, to: legacyDate, limit: '2', offset: '0' })
    .reply(200, {
      kind: 'plan',
      items: [],
      pagination: { limit: 2, offset: 0, total: 0, hasMore: false, nextOffset: null },
    })
    .get('/api/v2/sessions/timeline')
    .query({ kind: 'actual', from: legacyDate, to: legacyDate, limit: '2', offset: '0' })
    .reply(200, {
      kind: 'actual',
      items: [],
      pagination: { limit: 2, offset: 0, total: 0, hasMore: false, nextOffset: null },
    })
    .get('/api/v2/sessions/timeline')
    .query({ kind: 'plan', from: cutoverDate, to: cutoverDate, limit: '2', offset: '0' })
    .reply(200, {
      kind: 'plan',
      items: [],
      pagination: { limit: 2, offset: 0, total: 0, hasMore: false, nextOffset: null },
    })
    .get('/api/v2/sessions/timeline')
    .query({ kind: 'plan', from: cutoverDate, to: cutoverDate, limit: '2', offset: '0' })
    .reply(200, {
      kind: 'plan',
      items: [
        {
          source: 'v2',
          date: cutoverDate,
          legacy_id: null,
          revision: 2,
          data: linkedV2WorkoutPlan,
        },
      ],
      pagination: { limit: 2, offset: 0, total: 1, hasMore: false, nextOffset: null },
    })
    .get('/api/v2/sessions/timeline')
    .query({ kind: 'actual', from: cutoverDate, to: cutoverDate, limit: '2', offset: '0' })
    .reply(200, {
      kind: 'actual',
      items: [],
      pagination: { limit: 2, offset: 0, total: 0, hasMore: false, nextOffset: null },
    })
    .get(`/api/daily-plans/${legacyDate}`)
    .times(2)
    .reply(200, { plan: null, revision: 0 })
    .put(
      `/api/daily-plans/${legacyDate}`,
      (body: unknown) => JSON.stringify(body) === JSON.stringify(v1Plan),
    )
    .matchHeader('if-match', '0')
    .reply(200, { plan: v1Plan, revision: 1 })
    .get('/api/actuals')
    .query({ from: legacyDate, to: legacyDate, limit: '2', offset: '0' })
    .times(2)
    .reply(200, {
      actuals_write_version: 2,
      items: [],
      pagination: { hasMore: false, nextOffset: null },
    })
    .get('/api/actuals')
    .query({ from: '2025-09-10', to: legacyDate, limit: '100', offset: '0' })
    .reply(200, {
      actuals_write_version: 2,
      items: [],
      pagination: { hasMore: false, nextOffset: null },
    })
    .patch(
      `/api/actuals/by-date/${legacyDate}`,
      (body: unknown) =>
        JSON.stringify(body) ===
        JSON.stringify({
          changes: {
            gym: {
              sets: [
                {
                  exercise: 'Squat',
                  planned_reps: '8',
                  planned_load: '60 kg',
                  reps: 8,
                  load: 60,
                  RIR: '2',
                  tempo: '3010',
                },
              ],
              session_type: 'strength',
              done: true,
            },
          },
          append: true,
        }),
    )
    .matchHeader('if-match', '"0"')
    .reply(200, {
      date: legacyDate,
      id: 1,
      before: {},
      after: { gym: { done: true, sets: [{ exercise: 'Squat' }] } },
      revision: 'a'.repeat(64),
    })
    .put(
      `/api/planner/workouts/${workoutId}`,
      (body: { workout_id: string }) => body.workout_id === workoutId,
    )
    .times(2)
    .reply(200, { workout_id: workoutId })
    .get(`/api/v2/sessions/plans/${cutoverDate}`)
    .times(2)
    .reply(200, { day: null, revision: 0 })
    .put(`/api/v2/sessions/plans/${cutoverDate}`, (body: unknown) => {
      const plan = body as { version?: string; date?: string; sessions?: unknown[] };
      return (
        plan.version === 'DAY_PLAN v2' && plan.date === cutoverDate && plan.sessions?.length === 1
      );
    })
    .matchHeader('if-match', '0')
    .reply(200, { day: v2WorkoutPlan, revision: 1 })
    .put(`/api/v2/sessions/plans/${cutoverDate}/sessions/strength/workout-link`, {
      link: { workout_id: workoutId },
    })
    .matchHeader('if-match', '1')
    .reply(200, { day: linkedV2WorkoutPlan, revision: 2 })
    .get(`/api/v2/sessions/plans/${cutoverDate}`)
    .reply(200, { day: linkedV2WorkoutPlan, revision: 2 })
    .get(`/api/v2/sessions/plans/${cutoverDate}/sessions/strength/workout-sync`)
    .reply(200, { operation: null })
    .get('/api/integrations/intervals/config')
    .reply(200, { connected: true, athlete_id: 'synthetic-athlete', workout_type: 'WORKOUT' })
    .get(`/api/planner/workouts/${workoutId}`)
    .reply(200, { workout_id: workoutId, original: workout, xml: zwo(workout) })
    .post(
      `/api/v2/sessions/plans/${cutoverDate}/sessions/strength/workout-sync`,
      (body: unknown) =>
        JSON.stringify(body) ===
        JSON.stringify({
          confirmed: true,
          athlete_id: 'synthetic-athlete',
          workout_type: 'WORKOUT',
          reviewed_operation: null,
        }),
    )
    .matchHeader('if-match', '2')
    .reply(200, { day: linkedV2WorkoutPlan, revision: 3 })
    .get(`/api/v2/sessions/actuals/${cutoverDate}`)
    .reply(200, { day: null, revision: 0 })
    .put(
      `/api/v2/sessions/actuals/${cutoverDate}`,
      (body: { date: string; sessions?: { measured?: { RPE?: number; extra?: string } }[] }) =>
        body.date === cutoverDate &&
        body.sessions?.[0]?.measured?.RPE === 7.5 &&
        body.sessions?.[0]?.measured?.extra === 'preserved',
    )
    .matchHeader('if-match', '0')
    .reply(200, {
      day: {
        version: 'DAILY_ACTUALS v2',
        date: cutoverDate,
        sessions: [
          {
            session_id: 'actual-strength',
            sport: 'strength',
            planned_session_id: 'strength',
            measured: { RPE: 7.5, extra: 'preserved' },
            sets: [
              { set_id: 'set-1', recorded_name: 'Squat', reps: 8, load: { value: 60, unit: 'kg' } },
            ],
          },
        ],
      },
      revision: 1,
    })
    .get('/api/v2/sessions/capabilities')
    .reply(200, {
      versions: [],
      import_idempotency: false,
      cutover_date: null,
      default_format: 'v1',
    });

  try {
    nock.disableNetConnect();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const listed = (await client.listTools()).tools;
    const capabilityDescription = listed.find(
      (tool) => tool.name === 'session_capabilities_v2',
    )?.description;
    expect(capabilityDescription).toContain('inclusive first v2 training date');
    expect(capabilityDescription).toContain('default_format');
    expect(listed.find((tool) => tool.name === 'save_daily_plan')?.description).toContain(
      'save_plan_v2',
    );
    expect(listed.find((tool) => tool.name === 'save_daily_plan')?.description).toContain(
      'default_format is v1',
    );
    expect(listed.find((tool) => tool.name === 'save_plan_v2')?.description).toContain(
      'default_format is v2',
    );
    expect(listed.find((tool) => tool.name === 'gym_append_sets')?.description).toContain(
      'save_actuals_v2',
    );
    expect(listed.find((tool) => tool.name === 'workout_schedule')?.description).toContain(
      'never use this tool as a substitute for a v2 plan',
    );
    expect(listed.find((tool) => tool.name === 'set_workout_link_v2')?.description).toContain(
      'explicit user approval',
    );
    expect(listed.find((tool) => tool.name === 'sync_session_workout_v2')?.description).toContain(
      'explicit user approval',
    );

    const capabilities = await client.callTool({ name: 'session_capabilities_v2', arguments: {} });
    expect(capabilities.structuredContent).toMatchObject({
      cutover_date: cutoverDate,
      default_format: 'v1',
    });
    expect(capabilities.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining(cutoverDate) }),
      ]),
    );

    await client.callTool({ name: 'get_daily_plan', arguments: { date: legacyDate } });
    const legacyProposal = await client.callTool({
      name: 'propose_daily_plan',
      arguments: { plan: v1Plan, revision: 0, reason: 'Synthetic user-approved test plan' },
    });
    expect(legacyProposal.isError).not.toBe(true);
    const legacySave = await client.callTool({
      name: 'save_daily_plan',
      arguments: { plan: v1Plan, revision: 0 },
    });
    expect(legacySave.structuredContent).toMatchObject({ date: legacyDate, revision: 1 });

    const legacyActuals = await client.callTool({
      name: 'log_get',
      arguments: { date: legacyDate },
    });
    expect(legacyActuals.structuredContent).toMatchObject({ revision: '0' });
    const legacySetSave = await client.callTool({
      name: 'gym_append_sets',
      arguments: {
        date: legacyDate,
        revision: '0',
        sets: [
          {
            exercise: 'Squat',
            planned_reps: '8',
            planned_load: '60 kg',
            reps: 8,
            load: 60,
            RIR: '2',
            tempo: '3010',
          },
        ],
        session_type: 'strength',
        done: true,
      },
    });
    expect(legacySetSave.structuredContent).toMatchObject({ date: legacyDate });

    const legacyWorkout = await client.callTool({
      name: 'workout_schedule',
      arguments: { workout, date: legacyDate, target: 'local', rescale: false },
    });
    expect(legacyWorkout.structuredContent).toMatchObject({ date: legacyDate, target: 'local' });

    const localWorkout = await client.callTool({
      name: 'workout_build',
      arguments: workout,
    });
    expect(localWorkout.structuredContent).toMatchObject({ workout_id: workoutId });
    const v2Plan = v2WorkoutPlan;
    await client.callTool({ name: 'get_plan_v2', arguments: { date: cutoverDate } });
    const v2Proposal = await client.callTool({
      name: 'propose_plan_v2',
      arguments: { plan: v2Plan, revision: 0, reason: 'Synthetic user-approved test plan' },
    });
    expect(v2Proposal.isError).not.toBe(true);
    const v2Save = await client.callTool({
      name: 'save_plan_v2',
      arguments: { plan: v2Plan, revision: 0 },
    });
    expect(v2Save.structuredContent).toMatchObject({ revision: 1 });
    const v2WorkoutLink = await client.callTool({
      name: 'set_workout_link_v2',
      arguments: {
        date: cutoverDate,
        session_id: 'strength',
        link: { workout_id: workoutId },
        revision: 1,
      },
    });
    expect(v2WorkoutLink.structuredContent).toMatchObject({
      day: linkedV2WorkoutPlan,
      revision: 2,
    });

    const workoutPreview = await client.callTool({
      name: 'preview_session_workout_v2',
      arguments: { date: cutoverDate, session_id: 'strength' },
    });
    expect(workoutPreview.structuredContent).toMatchObject({
      revision: 2,
      account: { athlete_id: 'synthetic-athlete', workout_type: 'WORKOUT' },
    });
    const unapprovedWorkoutSync = await client.callTool({
      name: 'sync_session_workout_v2',
      arguments: {
        date: cutoverDate,
        session_id: 'strength',
        revision: 2,
        athlete_id: 'synthetic-athlete',
        workout_type: 'WORKOUT',
        reviewed_operation: null,
        confirmed: false,
      },
    });
    expect(unapprovedWorkoutSync.isError).toBe(true);
    const approvedWorkoutSync = await client.callTool({
      name: 'sync_session_workout_v2',
      arguments: {
        date: cutoverDate,
        session_id: 'strength',
        revision: 2,
        athlete_id: 'synthetic-athlete',
        workout_type: 'WORKOUT',
        reviewed_operation: null,
        confirmed: true,
      },
    });
    expect(approvedWorkoutSync.structuredContent).toMatchObject({ revision: 3 });

    for (const RPE of [-1, 11, '5']) {
      const invalid = await client.callTool({
        name: 'save_actuals_v2',
        arguments: {
          actuals: {
            version: 'DAILY_ACTUALS v2',
            date: cutoverDate,
            sessions: [
              { session_id: 'actual-strength', sport: 'strength', measured: { RPE }, sets: [] },
            ],
          },
          revision: 0,
        },
      });
      expect(invalid.isError).toBe(true);
      expect(invalid.content).toEqual(
        expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('RPE') })]),
      );
    }

    await client.callTool({ name: 'get_actuals_v2', arguments: { date: cutoverDate } });
    const actualsSave = await client.callTool({
      name: 'save_actuals_v2',
      arguments: {
        actuals: {
          version: 'DAILY_ACTUALS v2',
          date: cutoverDate,
          sessions: [
            {
              session_id: 'actual-strength',
              sport: 'strength',
              planned_session_id: 'strength',
              measured: { RPE: 7.5, extra: 'preserved' },
              sets: [
                {
                  set_id: 'set-1',
                  recorded_name: 'Squat',
                  reps: 8,
                  load: { value: 60, unit: 'kg' },
                },
              ],
            },
          ],
        },
        revision: 0,
      },
    });
    expect(actualsSave.structuredContent).toMatchObject({
      revision: 1,
      day: { sessions: [{ measured: { RPE: 7.5, extra: 'preserved' } }] },
    });

    const unavailableCutover = await client.callTool({
      name: 'session_capabilities_v2',
      arguments: {},
    });
    expect(unavailableCutover.structuredContent).toMatchObject({ cutover_date: null });
    expect(unavailableCutover.structuredContent).toMatchObject({ default_format: 'v1' });
    expect(unavailableCutover.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining('"cutover_date":null') }),
      ]),
    );
    scope.done();
  } finally {
    nock.enableNetConnect();
    await client.close();
    await server.close();
  }
  await runProviderGuardScenario();
});
