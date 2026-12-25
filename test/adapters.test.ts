import { it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import nock from 'nock';
import { Intervals, importedRide } from '../src/adapters/intervals.js';
import { MetricCore } from '../src/adapters/metriccore.js';
import { dailyPlan } from '../src/engine/dailyPlan.js';
import { actualsV2, planV2 } from '../src/engine/sessionV2.js';
import { config } from './config.js';

const date = '2026-03-10';
const revision = 'a'.repeat(64);
const sets = [{ exercise: 'Squat', reps: 8, load: 60 }];
const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => 'upstream-access');
const intervals = new Intervals(metric);
const authorization = { authorization: 'Bearer upstream-access' };
const api = () => nock(config.METRICCORE_BASE_URL, { reqheaders: authorization });
const connected = (scope: nock.Scope) =>
  scope.get('/api/integrations/intervals/config').reply(200, { connected: true });
const actualsReady = (count = 1) =>
  api()
    .get('/api/actuals')
    .query({ from: date, to: date, limit: '2', offset: '0' })
    .times(count)
    .reply(200, {
      actuals_write_version: 2,
      items: [{ id: 42, date, data: { date }, revision }],
      pagination: { hasMore: false, nextOffset: null },
    });

it('uses separate v2 sessions with revisions, explicit links and retry-safe imports', async () => {
  const plan = planV2.parse({
    version: 'DAY_PLAN v2',
    date,
    status: 'planned',
    sessions: [
      { session_id: 'p', sport: 'strength', exercises: [] },
      { session_id: 'q', sport: 'strength', exercises: [] },
    ],
  });
  const session = {
    session_id: 'a',
    sport: 'strength',
    planned_session_id: 'p',
    sets: [],
    provider_activity: { provider: 'intervals', account_id: 'account', external_id: 'event' },
  };
  const actual = actualsV2.parse({
    version: 'DAILY_ACTUALS v2',
    date,
    sessions: [session],
  });
  const scope = api()
    .get('/api/v2/sessions/capabilities')
    .reply(200, { versions: ['DAY_PLAN v2', 'DAILY_ACTUALS v2'], import_idempotency: true })
    .get(`/api/v2/sessions/plans/${date}`)
    .reply(200, { day: plan, revision: 3 })
    .put(
      `/api/v2/sessions/plans/${date}`,
      (body: unknown) => JSON.stringify(body) === JSON.stringify(plan),
    )
    .matchHeader('if-match', '3')
    .reply(200, { day: plan, revision: 4 })
    .post('/api/v2/sessions/actuals/import', { date, session })
    .reply(200, { day: actual, revision: 5, imported: true })
    .post('/api/v2/sessions/actuals/import', { date, session })
    .reply(200, { day: actual, revision: 5, imported: false })
    .get(`/api/v2/sessions/actuals/${date}`)
    .reply(409, { error: 'legacy' });
  expect((await metric.sessionCapabilities()).import_idempotency).toBe(true);
  expect(await metric.sessionDay('plans', date)).toEqual({ day: plan, revision: 3 });
  expect(await metric.saveSessionDay('plans', plan, 3)).toEqual({ day: plan, revision: 4 });
  expect((await metric.importSession(date, session)).imported).toBe(true);
  expect((await metric.importSession(date, session)).imported).toBe(false);
  await expect(metric.sessionDay('actuals', date)).rejects.toThrow('legacy data exists');
  scope.done();
});

it('distinguishes a v2 upgrade requirement from an ordinary v1 conflict', async () => {
  const scope = api()
    .get(`/api/daily-plans/${date}`)
    .reply(409, { error: 'upgrade', code: 'SESSION_V2_UPGRADE_REQUIRED' })
    .get('/api/actuals')
    .query({ from: date, to: date, limit: '2', offset: '0' })
    .reply(409, { error: 'upgrade', code: 'SESSION_V2_UPGRADE_REQUIRED' });
  await expect(metric.getPlan(date)).rejects.toThrow('Use the versioned session tools');
  await expect(metric.write(date, { sleep_h: 8 }, revision)).rejects.toThrow(
    'Use the versioned session tools',
  );
  scope.done();
});

it('reports protected historical plan fields without suggesting an overwrite', async () => {
  const plan = dailyPlan.parse(JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8')));
  const scope = api()
    .put('/api/daily-plans/' + plan.date)
    .reply(409, { error: 'protected', code: 'PLAN_UNKNOWN_FIELDS' });
  await expect(metric.savePlan(plan, 1)).rejects.toThrow('historical fields');
  scope.done();
});

it('preserves historical fields when reading and saving a v1 plan', async () => {
  const plan = dailyPlan.parse(JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8')));
  const legacy = {
    ...plan,
    custom: { keep: true },
    gym: {
      ...plan.gym,
      targets: plan.gym.targets.map((target) => ({ ...target, vendor: { keep: true } })),
    },
  };
  const updated = { ...legacy, plan_notes: 'updated' };
  const scope = api()
    .get(`/api/daily-plans/${plan.date}`)
    .reply(200, { plan: legacy, revision: 1 })
    .put(
      `/api/daily-plans/${plan.date}`,
      (body: unknown) => JSON.stringify(body) === JSON.stringify(updated),
    )
    .matchHeader('if-match', '1')
    .reply(200, { plan: updated, revision: 2 });
  expect((await metric.getPlan(plan.date)).plan).toEqual(legacy);
  expect((await metric.savePlan(updated, 1)).plan).toEqual(updated);
  scope.done();
});

it('sends explicit target operations with the expected plan revision', async () => {
  const plan = dailyPlan.parse(JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8')));
  const targetOperations = [{ op: 'remove' as const, index: 0 }];
  const scope = api()
    .put(
      `/api/daily-plans/${plan.date}`,
      (body: unknown) => JSON.stringify(body) === JSON.stringify({ plan, targetOperations }),
    )
    .matchHeader('if-match', '5')
    .reply(200, { plan, revision: 6 });
  expect((await metric.savePlan(plan, 5, targetOperations)).revision).toBe(6);
  scope.done();
});

it('fails closed rather than silently dropping an unsupported historical key', async () => {
  const plan = JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8'));
  Object.defineProperty(plan.gym.targets[0], '__proto__', {
    value: { historical: true },
    enumerable: true,
  });
  const scope = api().get(`/api/daily-plans/${plan.date}`).reply(200, { plan, revision: 1 });
  await expect(metric.getPlan(plan.date)).rejects.toThrow('cannot be safely preserved');
  scope.done();
});

it('preserves mixed versioned and legacy timeline records and their revisions', async () => {
  const actual = {
    version: 'DAILY_ACTUALS v2',
    date,
    sessions: [
      { session_id: 'a', sport: 'strength', sets: [] },
      { session_id: 'b', sport: 'strength', sets: [] },
    ],
  };
  const legacy = { date: '2026-03-09', gym: { done: true } };
  const body = {
    kind: 'actual',
    items: [
      { date, source: 'v2', legacy_id: null, revision: 3, data: actual },
      { date: legacy.date, source: 'legacy', legacy_id: 1, revision: 'hash', data: legacy },
    ],
    pagination: { limit: 30, offset: 0, total: 2, hasMore: false, nextOffset: null },
  };
  const scope = api()
    .get('/api/v2/sessions/timeline')
    .query({ kind: 'actual', from: '2026-03-01', to: date, limit: '30', offset: '0' })
    .reply(200, body);
  expect(await metric.sessionTimeline('actual', '2026-03-01', date, 30, 0)).toEqual(body);
  scope.done();
});

it('uses training routes for dashboard and masterplan, preserving conflict errors', async () => {
  const revision = { plan_id: 'p1', expected_version: 1, markdown: 'Updated strategy' };
  const scope = api()
    .get('/api/training/dashboard?date=2026-03-10')
    .reply(200, { snapshot: { ftp_target: 250 }, performance_goals: { competitions: [] } })
    .get('/api/training/masterplan?section=goals')
    .reply(200, { markdown: 'goals' })
    .get('/api/training/masterplan/history?limit=5&offset=0')
    .reply(200, { items: [] })
    .put('/api/training/masterplan', revision)
    .reply(409, { error: 'conflict' });
  expect(await metric.dashboard(date)).toMatchObject({ snapshot: { ftp_target: 250 } });
  expect(await metric.masterplan('goals')).toEqual({ markdown: 'goals' });
  expect(await metric.masterplanHistory(5, 0)).toEqual({ items: [] });
  await expect(metric.saveMasterplan(revision)).rejects.toThrow(
    'Masterplan version or selection changed',
  );
  scope.done();
});

it('provides actionable set-type errors without exposing other upstream errors', async () => {
  const plan = dailyPlan.parse(JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8')));
  const rule =
    'Each gym.targets entry must describe one set type. Split top and backoff sets or different set schemes into separate entries.';
  const scope = api()
    .put('/api/daily-plans/' + plan.date)
    .reply(400, { error: rule })
    .put('/api/daily-plans/' + plan.date)
    .reply(400, { error: 'internal detail' });
  await expect(metric.savePlan(plan, 1)).rejects.toThrow(rule);
  await expect(metric.savePlan(plan, 1)).rejects.toThrow('Invalid daily plan.');
  scope.done();
});

it('reports safe field-level validation errors and hides unrelated upstream details', async () => {
  const ready = actualsReady(3);
  const scope = api()
    .patch('/api/actuals/by-date/' + date)
    .reply(400, { error: 'Invalid value at ride.RPE' })
    .patch('/api/actuals/by-date/' + date)
    .reply(400, { error: 'Invalid value at gym.sets[].reps' })
    .patch('/api/actuals/by-date/' + date)
    .reply(400, { error: 'sensitive internal detail' });
  await expect(metric.write(date, { ride: { RPE: 11 } }, revision)).rejects.toThrow(
    'Invalid value at ride.RPE',
  );
  await expect(
    metric.write(date, { gym: { sets: [{ exercise: 'Row', reps: -1 }] } }, revision),
  ).rejects.toThrow('Invalid value at gym.sets[].reps');
  await expect(metric.write(date, { ride: { RPE: 11 } }, revision)).rejects.toThrow(
    'Invalid training update. Check its fields.',
  );
  scope.done();
  ready.done();
});

it('reads revisions separately and saves only with the supplied expected revision', async () => {
  const plan = dailyPlan.parse(JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8')));
  const scope = api()
    .get('/api/daily-plans/' + plan.date)
    .reply(200, { plan, revision: 42 })
    .get('/api/daily-plans/2026-03-11')
    .reply(200, { plan: null, revision: 0 })
    .get('/api/daily-plans?from=' + plan.date + '&to=2026-03-11')
    .reply(200, { items: [plan], revisions: { [plan.date]: 42 } })
    .put(
      '/api/daily-plans/' + plan.date,
      (body: unknown) => JSON.stringify(body) === JSON.stringify(plan),
    )
    .matchHeader('if-match', '42')
    .reply(200, { plan, revision: 43 })
    .put(
      '/api/daily-plans/' + plan.date,
      (body: unknown) => JSON.stringify(body) === JSON.stringify(plan),
    )
    .matchHeader('if-match', '42')
    .reply(409, { error: 'conflict' })
    .put('/api/daily-plans/2026-03-11')
    .matchHeader('if-match', '0')
    .reply(200, { plan: { ...plan, date: '2026-03-11' }, revision: 44 });
  expect(await metric.getPlan(plan.date)).toEqual({
    date: plan.date,
    plan,
    revision: 42,
    has_plan: true,
  });
  expect(await metric.getPlan('2026-03-11')).toEqual({
    date: '2026-03-11',
    plan: null,
    revision: 0,
    has_plan: false,
  });
  expect(await metric.listPlans(plan.date, '2026-03-11')).toEqual({
    items: [plan],
    revisions: { [plan.date]: 42 },
  });
  expect(await metric.savePlan(plan, 42)).toMatchObject({ plan, revision: 43 });
  await expect(metric.savePlan(plan, 42)).rejects.toThrow(
    'Read the plan again, show the differences, and reapply the change',
  );
  expect(await metric.savePlan({ ...plan, date: '2026-03-11' }, 0)).toMatchObject({ revision: 44 });
  scope.done();
});

it('moves and swaps only with both expected revisions and reports conflicts', async () => {
  const plan = dailyPlan.parse(JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8')));
  const destination = '2026-03-11';
  const moved = { ...plan, date: destination, status: 'updated' };
  const swapped = { ...plan, status: 'updated' };
  const scope = api()
    .post('/api/daily-plans/' + plan.date + '/move', {
      destination,
      targetRevision: 0,
      swap: false,
    })
    .matchHeader('if-match', '4')
    .reply(200, { plan: moved, revision: 5, swappedPlan: null, swappedRevision: null })
    .post('/api/daily-plans/' + plan.date + '/move', { destination, targetRevision: 8, swap: true })
    .matchHeader('if-match', '4')
    .reply(200, { plan: moved, revision: 9, swappedPlan: swapped, swappedRevision: 10 })
    .post('/api/daily-plans/' + plan.date + '/move', {
      destination,
      targetRevision: 0,
      swap: false,
    })
    .matchHeader('if-match', '4')
    .reply(409, { error: 'A plan already exists on the destination date.' });
  expect(await metric.movePlan(plan.date, destination, 4, 0, false)).toMatchObject({
    plan: moved,
    revision: 5,
    swappedPlan: null,
    swappedRevision: null,
    warning: expect.stringContaining('Intervals.icu or Zwift'),
  });
  expect(await metric.movePlan(plan.date, destination, 4, 8, true)).toMatchObject({
    plan: moved,
    revision: 9,
    swappedPlan: swapped,
    swappedRevision: 10,
  });
  await expect(metric.movePlan(plan.date, destination, 4, 0, false)).rejects.toThrow(
    'show the differences',
  );
  scope.done();
});

it('rejects missing or inconsistent revision metadata instead of writing unconditionally', async () => {
  const plan = dailyPlan.parse(JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8')));
  const scope = api()
    .get('/api/daily-plans/' + plan.date)
    .reply(200, { plan })
    .get('/api/daily-plans/' + plan.date)
    .reply(200, { plan, revision: 0 })
    .get('/api/daily-plans?from=' + plan.date + '&to=' + plan.date)
    .reply(200, { items: [plan], revisions: {} });
  await expect(metric.getPlan(plan.date)).rejects.toThrow();
  await expect(metric.getPlan(plan.date)).rejects.toThrow('Inconsistent daily plan revision');
  await expect(metric.listPlans(plan.date, plan.date)).rejects.toThrow(
    'Missing daily plan revision',
  );
  // @ts-expect-error Runtime callers must also supply a revision.
  await expect(metric.savePlan(plan)).rejects.toThrow();
  scope.done();
});

it('uses MetricCore for per-user Intervals configuration and ride import without identity headers', async () => {
  const ready = actualsReady();
  const calls = connected(api())
    .get('/api/integrations/intervals/activities/i42')
    .reply(200, {
      activity: {
        id: 'i42',
        start_date_local: date + 'T12:00:00',
        type: 'VirtualRide',
        name: 'Zwift',
        moving_time: 1800,
        icu_weighted_avg_watts: 189,
        average_heartrate: 134,
        average_cadence: 88,
        decoupling: 0,
      },
    });
  const ride = importedRide(await intervals.activity('i42'));
  const actuals = api()
    .patch('/api/actuals/by-date/' + date, { changes: { ride }, append: false })
    .reply(200, {
      date,
      id: 42,
      before: { ride: { NP_W: null } },
      after: { ride },
      revision,
    });
  expect((await metric.write(date, { ride }, revision)).before).toMatchObject({
    ride: { NP_W: null },
  });
  calls.done();
  actuals.done();
  ready.done();
});

it('refuses Intervals operations when the MetricCore user has no connected account', async () => {
  const disconnected = api()
    .get('/api/integrations/intervals/config')
    .reply(200, { connected: false });
  await expect(intervals.activity('i42')).rejects.toThrow('No Intervals account');
  disconnected.done();
});

it('appends gym sets while preserving ride fields', async () => {
  const ready = actualsReady();
  const extra = { exercise: 'Row', reps: 6 };
  const calls = api()
    .patch('/api/actuals/by-date/' + date, { changes: { gym: { sets: [extra] } }, append: true })
    .matchHeader('if-match', `"${revision}"`)
    .reply(200, {
      date,
      id: 42,
      before: { gym: { sets } },
      after: { gym: { sets: [...sets, extra] } },
      revision,
    });
  expect(await metric.write(date, { gym: { sets: [extra] } }, revision, true)).toMatchObject({
    before: { gym: { sets } },
    after: { gym: { sets: [...sets, extra] } },
  });
  calls.done();
  ready.done();
});

it('does not send writes to a backend without revision enforcement', async () => {
  const scope = api()
    .get('/api/actuals')
    .query({ from: date, to: date, limit: '2', offset: '0' })
    .reply(200, {
      actuals_write_version: 1,
      items: [],
      pagination: { hasMore: false, nextOffset: null },
    });
  await expect(metric.write(date, { sleep_h: 8 }, '0')).rejects.toThrow(
    'updated MetricCore backend',
  );
  scope.done();
});

it('returns an absent-day revision and refuses ambiguous dates', async () => {
  const scope = api()
    .get('/api/actuals')
    .query({ from: date, to: date, limit: '2', offset: '0' })
    .reply(200, {
      actuals_write_version: 2,
      items: [],
      pagination: { hasMore: false, nextOffset: null },
    })
    .get('/api/actuals')
    .query({ from: date, to: date, limit: '2', offset: '0' })
    .reply(200, {
      actuals_write_version: 2,
      items: [
        { id: 1, date, data: { date }, revision },
        { id: 2, date, data: { date }, revision },
      ],
      pagination: { hasMore: false, nextOffset: null },
    });
  expect(await metric.actualsState(date)).toEqual({ date, item: null, revision: '0' });
  await expect(metric.write(date, { sleep_h: 8 }, '0')).rejects.toThrow('multiple records');
  scope.done();
});

it('records a morning check separately and retains it when later actuals arrive', async () => {
  const ready = actualsReady(3);
  const check = { energy: 'fit', soreness: 'none', discomfort: 'none' };
  const ride = { done: true, NP_W: 190 };
  const calls = api()
    .patch('/api/actuals/by-date/' + date, {
      changes: { sleep_h: 8, stress: 'grün', morning_check: check },
      append: false,
    })
    .reply(200, {
      date,
      id: 42,
      before: {},
      after: { sleep_h: 8, stress: 'grün', morning_check: check },
      revision,
    })
    .patch('/api/actuals/by-date/' + date, { changes: { ride }, append: false })
    .reply(200, { date, id: 42, before: {}, after: { ride }, revision })
    .patch('/api/actuals/by-date/' + date, {
      changes: { morning_check: { energy: 'tired' } },
      append: false,
    })
    .reply(200, {
      date,
      id: 42,
      before: { morning_check: { energy: 'fit' } },
      after: { morning_check: { energy: 'tired' } },
      revision,
    });
  await metric.write(date, { sleep_h: 8, stress: 'grün', morning_check: check }, revision);
  await metric.write(date, { ride }, revision);
  await metric.write(date, { morning_check: { energy: 'tired' } }, revision);
  calls.done();
  ready.done();
});

it('rejects ambiguous records and older backends without unsafe fallback', async () => {
  const ready = actualsReady(2);
  const calls = api()
    .patch('/api/actuals/by-date/' + date)
    .reply(409, { error: 'Multiple entries exist' })
    .patch('/api/actuals/by-date/' + date)
    .reply(404, { error: 'Not found' });
  await expect(metric.write(date, { sleep_h: 8 }, revision)).rejects.toThrow('multiple records');
  await expect(metric.write(date, { sleep_h: 8 }, revision)).rejects.toThrow(
    'updated MetricCore backend',
  );
  calls.done();
  ready.done();
});

it('delegates workout scheduling to the user-linked MetricCore Intervals proxy', async () => {
  const scope = connected(api())
    .post('/api/integrations/intervals/events', {
      uid: 'stable',
      date,
      name: 'Ride',
      zwo_xml: '<xml/>',
    })
    .query({ upsert: 'true' })
    .reply(200, { id: 9 });
  expect(await intervals.schedule('stable', date, 'Ride', '<xml/>')).toEqual({ id: 9 });
  scope.done();
});
