import { it, expect } from 'vitest';
import nock from 'nock';
import { MetricCore } from '../src/adapters/metriccore.js';
import { Intervals } from '../src/adapters/intervals.js';
import { Planner } from '../src/mcp/planner.js';
import { week, serialize } from '../src/mcp/context.js';
import { hash } from '../src/store/db.js';
import { zwo } from '../src/engine/zwo.js';
import { config } from './config.js';

const date = '2026-03-10';
const w = { name: 'Z2', steps: [{ type: 'steady' as const, sec: 120, power: 0.7 }] };
const authorization = { authorization: 'Bearer delegated-metriccore-token' };
const scope = () => nock(config.METRICCORE_BASE_URL, { reqheaders: authorization });
const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => 'delegated-metriccore-token');
const planner = new Planner('one', new Intervals(metric), metric);
const workoutId = (sub: string, original: typeof w, xml: string) =>
  hash(JSON.stringify([sub, original, xml]));

it('stores and reads planner records in MetricCore and proxies Intervals per user', async () => {
  const xml = zwo(w);
  const localId = workoutId('one', w, xml);
  const build = scope()
    .put('/api/planner/workouts/' + localId, { workout_id: localId, original: w, xml })
    .reply(200, { workout_id: localId });
  const built = await planner.build(w);
  expect(built.workout_id).toBe(localId);
  build.done();
  const read = scope()
    .get('/api/planner/workouts/' + localId)
    .reply(200, { workout_id: localId, original: w, xml });
  expect(await planner.read(localId)).toEqual({ original: w, xml });
  read.done();

  const scheduledId = workoutId('one', w, xml);
  const profile = { id: 5, ftp: 250, weight: 78 };
  const mc = scope()
    .get('/api/planner/ftp')
    .reply(200, { reference_ftp: null, working_ftp: null })
    .get('/api/integrations/intervals/config')
    .reply(200, { connected: true, athlete_id: 'per-user-only' })
    .get('/api/integrations/intervals/profile')
    .reply(200, { profile })
    .put('/api/planner/ftp', { reference_ftp: 250, working_ftp: 250 })
    .reply(200, { reference_ftp: 250, working_ftp: 250 })
    .put('/api/planner/workouts/' + scheduledId, { workout_id: scheduledId, original: w, xml })
    .reply(200, { workout_id: scheduledId })
    .get('/api/integrations/intervals/config')
    .reply(200, { connected: true })
    .post(
      '/api/integrations/intervals/events',
      (body) =>
        typeof body.uid === 'string' &&
        body.date === date &&
        body.name === 'Z2' &&
        body.zwo_xml === xml,
    )
    .reply(200, { id: 99 })
    .put(/\/api\/planner\/scheduled-workouts\/.+/)
    .reply(200, {});
  const result = await planner.schedule(w, date, 'intervals', true);
  expect(result).toMatchObject({ event_id: 99, reference_ftp: 250, working_ftp: 250 });
  mc.done();

  const settings = scope()
    .get('/api/planner/ftp')
    .reply(200, { reference_ftp: 250, working_ftp: 250 })
    .put('/api/planner/ftp', { reference_ftp: 250, working_ftp: 225 })
    .reply(200, { reference_ftp: 250, working_ftp: 225 });
  expect(await planner.update('work', 225, false, date)).toMatchObject({
    reference_ftp: 250,
    working_ftp: 225,
    factor: 0.9,
  });
  settings.done();
});

it('uses Monday through Sunday across year boundaries', () => {
  expect(week('2027-01-03')).toEqual({ from: '2026-12-28', to: '2027-01-03' });
});

it('serializes overlapping day writes even after a failure', async () => {
  const order: number[] = [];
  const first = serialize('same', async () => {
    order.push(1);
    await Promise.resolve();
    order.push(2);
    throw Error();
  });
  const second = serialize('same', async () => order.push(3));
  await Promise.allSettled([first, second]);
  expect(order).toEqual([1, 2, 3]);
});
