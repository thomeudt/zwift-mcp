import { it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import nock from 'nock';
import { Intervals, importedRide } from '../src/adapters/intervals.js';
import { MetricCore } from '../src/adapters/metriccore.js';
import { dailyPlan } from '../src/engine/dailyPlan.js';
import { config } from './config.js';

const date = '2026-03-10';
const sets = [{ exercise: 'Squat', reps: 8, load: 60 }];
const row = {
  id: 42,
  user_id: '1',
  date,
  data: { date, extra: true, gym: { sets, volume_kg: 480 }, ride: { RPE: 5 } },
};
const page = (items: unknown[], hasMore = false) => ({
  items,
  pagination: { hasMore, nextOffset: hasMore ? 30 : null, total: 31, offset: 0, limit: 30 },
});
const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => 'upstream-access');
const intervals = new Intervals(metric);
const authorization = { authorization: 'Bearer upstream-access' };
const api = () => nock(config.METRICCORE_BASE_URL, { reqheaders: authorization });
const connected = (scope: nock.Scope) =>
  scope.get('/api/integrations/intervals/config').reply(200, { connected: true });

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

it('reads revisions separately and saves only with the supplied expected revision', async () => {
  const plan = dailyPlan.parse(JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8')));
  const scope = api()
    .get('/api/daily-plans/' + plan.date)
    .reply(200, { plan, revision: 42 })
    .get('/api/daily-plans/2026-03-11')
    .reply(200, { plan: null, revision: 0 })
    .get('/api/daily-plans?from=' + plan.date + '&to=2026-03-11')
    .reply(200, { items: [plan], revisions: { [plan.date]: 42 } })
    .put('/api/daily-plans/' + plan.date, plan)
    .matchHeader('if-match', '42')
    .reply(200, { plan, revision: 43 })
    .put('/api/daily-plans/' + plan.date, plan)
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
    .get('/api/actuals?limit=30&offset=0')
    .reply(200, page([{ ...row, date: '2026-03-11' }], true))
    .get('/api/actuals?limit=30&offset=30')
    .reply(200, page([row]))
    .put('/api/actuals/42', {
      date,
      extra: true,
      gym: { sets },
      ride: {
        RPE: 5,
        done: true,
        duration_min: 30,
        NP_W: 189,
        avg_HR: 134,
        cadence_rpm: 88,
        HR_drift_pct: 0,
        HF_drift_pct: 0,
        notes: 'Zwift',
      },
    })
    .reply(200, { changes: 1 });
  expect((await metric.write(date, { ride })).before).toMatchObject({ ride: { NP_W: null } });
  calls.done();
  actuals.done();
});

it('refuses Intervals operations when the MetricCore user has no connected account', async () => {
  const disconnected = api()
    .get('/api/integrations/intervals/config')
    .reply(200, { connected: false });
  await expect(intervals.activity('i42')).rejects.toThrow('No Intervals account');
  disconnected.done();
});

it('appends gym sets while preserving ride fields', async () => {
  const extra = { exercise: 'Row', reps: 6 };
  const calls = api()
    .get('/api/actuals?limit=30&offset=0')
    .reply(200, page([row]))
    .put('/api/actuals/42', {
      date,
      extra: true,
      ride: { RPE: 5 },
      gym: { sets: [...sets, extra] },
    })
    .reply(200, { changes: 1 });
  await metric.write(date, { gym: { sets: [extra] } }, true);
  calls.done();
});

it('records a morning check separately and retains it when later actuals arrive', async () => {
  const check = { energy: 'fit', soreness: 'none', discomfort: 'none' };
  const morning = { date, sleep_h: 8, stress: 'grün', morning_check: check };
  const entry = { ...row, data: morning };
  const ride = { done: true, NP_W: 190 };
  const calls = api()
    .get('/api/actuals?limit=30&offset=0')
    .reply(200, page([]))
    .post('/api/actuals', morning)
    .reply(201, { id: row.id })
    .get('/api/actuals?limit=30&offset=0')
    .reply(200, page([entry]))
    .put('/api/actuals/42', { ...morning, ride })
    .reply(200, { changes: 1 })
    .get('/api/actuals?limit=30&offset=0')
    .reply(200, page([{ ...entry, data: { ...morning, ride } }]))
    .put('/api/actuals/42', { ...morning, ride, morning_check: { ...check, energy: 'tired' } })
    .reply(200, { changes: 1 });
  await metric.write(date, { sleep_h: 8, stress: 'grün', morning_check: check });
  await metric.write(date, { ride });
  await metric.write(date, { morning_check: { energy: 'tired' } });
  calls.done();
});

it('stops at an older date and creates a new day', async () => {
  const calls = api()
    .get('/api/actuals?limit=30&offset=0')
    .reply(200, page([{ ...row, date: '2026-02-01' }], true))
    .post('/api/actuals', { date, sleep_h: 8 })
    .reply(201, { id: 5 });
  expect((await metric.write(date, { sleep_h: 8 })).id).toBe(5);
  calls.done();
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
