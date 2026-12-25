import { it, expect, vi } from 'vitest';
import nock from 'nock';
import { MetricCore } from '../src/adapters/metriccore.js';
import { Intervals } from '../src/adapters/intervals.js';
import { Planner } from '../src/mcp/planner.js';
import { week, serialize } from '../src/mcp/context.js';
import { hash } from '../src/store/db.js';
import { zwo } from '../src/engine/zwo.js';
import { scale } from '../src/engine/workout.js';
import { config } from './config.js';

const date = '2026-03-10';
const w = { name: 'Z2', steps: [{ type: 'steady' as const, sec: 120, power: 0.7 }] };
const authorization = { authorization: 'Bearer delegated-metriccore-token' };
const scope = () => nock(config.METRICCORE_BASE_URL, { reqheaders: authorization });
const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => 'delegated-metriccore-token');
const planner = new Planner('one', new Intervals(metric), metric);
const workoutId = (sub: string, original: typeof w, xml: string) =>
  hash(JSON.stringify([sub, original, xml]));

it.each([
  [{ reference_ftp: null, working_ftp: null }, 250, 250],
  [{ reference_ftp: 240, working_ftp: null }, 240, 240],
  [{ reference_ftp: null, working_ftp: 225 }, 250, 225],
])(
  'reads profile and zones without initializing missing FTP settings',
  async (stored, ref, work) => {
    const reads = scope()
      .get('/api/integrations/intervals/config')
      .twice()
      .reply(200, { connected: true })
      .get('/api/integrations/intervals/profile')
      .twice()
      .reply(200, { profile: { id: 5, ftp: 250, power_zones: [50] } })
      .get('/api/planner/ftp')
      .twice()
      .reply(200, stored);
    const unexpectedWrite = scope().put('/api/planner/ftp');
    unexpectedWrite.reply(500, { error: 'Unexpected FTP write' });
    try {
      expect(await planner.profile()).toMatchObject({ reference_ftp: ref, working_ftp: work });
      expect(await planner.zones()).toMatchObject({
        working_ftp: work,
        zones: [{ upper_watts: Math.round(work / 2) }],
      });
      reads.done();
    } finally {
      nock.removeInterceptor(unexpectedWrite);
    }
  },
);

it('reports scaled target metrics relative to working FTP without changing the ZWO', async () => {
  const original = { name: 'Z2 hour', steps: [{ type: 'steady' as const, sec: 3600, power: 0.7 }] };
  const xml = zwo(scale(original, 0.9));
  const id = workoutId('one', original, xml);
  const calls = scope()
    .get('/api/planner/ftp')
    .reply(200, { reference_ftp: 250, working_ftp: 225 })
    .put('/api/planner/workouts/' + id, { workout_id: id, original, xml })
    .reply(200, { workout_id: id });
  const scheduled = await planner.schedule(original, date, 'local', true);
  expect(scheduled.IF).toBeCloseTo(0.7, 12);
  expect(scheduled.TSS).toBeCloseTo(49, 10);
  expect(xml).toContain('Power="0.63"');
  calls.done();
});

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
    .query({ upsert: 'true' })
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
  expect(await planner.update('work', 225, false)).toMatchObject({
    reference_ftp: 250,
    working_ftp: 225,
    factor: 0.9,
  });
  settings.done();
});

it('reuses the scheduling UID when FTP scaling changes', async () => {
  const xmls: string[] = [];
  const uids: string[] = [];
  let ftpRead = 0;
  const providerEvents = new Map<string, number>();
  const firstId = workoutId('one', w, zwo(w));
  const secondId = workoutId('one', w, zwo(scale(w, 0.9)));
  const calls = scope()
    .get('/api/planner/ftp')
    .twice()
    .reply(200, () => ({ reference_ftp: 250, working_ftp: ++ftpRead === 1 ? 250 : 225 }))
    .put('/api/planner/workouts/' + firstId)
    .reply(200, { workout_id: firstId })
    .put('/api/planner/workouts/' + secondId)
    .reply(200, { workout_id: secondId })
    .get('/api/integrations/intervals/config')
    .twice()
    .reply(200, { connected: true })
    .post('/api/integrations/intervals/events', (body) => {
      if (
        !body ||
        typeof body !== 'object' ||
        !('uid' in body) ||
        !('zwo_xml' in body) ||
        typeof body.uid !== 'string' ||
        typeof body.zwo_xml !== 'string'
      )
        return false;
      uids.push(body.uid);
      xmls.push(body.zwo_xml);
      const id = providerEvents.get(body.uid) ?? providerEvents.size + 1;
      providerEvents.set(body.uid, id);
      return true;
    })
    .query({ upsert: 'true' })
    .twice()
    .reply(200, { id: 1 })
    .put(/\/api\/planner\/scheduled-workouts\/[^/]+/)
    .twice()
    .reply(200, {});
  const first = await planner.schedule(w, date, 'intervals', true);
  const second = await planner.schedule(w, date, 'intervals', true);
  expect(first).toHaveProperty('event_id', 1);
  expect(second).toHaveProperty('event_id', 1);
  expect(uids[0]).toBe(uids[1]);
  expect(xmls[0]).not.toBe(xmls[1]);
  expect(providerEvents.size).toBe(1);
  calls.done();
});

it('reports an uncertain upload and a confirmed partial scheduling failure', async () => {
  const workout = workoutId('one', w, zwo(w));
  const uid = 'zwift-mcp-' + hash(JSON.stringify(['one', date, w]));
  const calls = scope()
    .put('/api/planner/workouts/' + workout)
    .twice()
    .reply(200, { workout_id: workout })
    .get('/api/integrations/intervals/config')
    .twice()
    .reply(200, { connected: true })
    .post('/api/integrations/intervals/events')
    .query({ upsert: 'true' })
    .reply(502, { error: 'Could not connect to Intervals.icu' })
    .post('/api/integrations/intervals/events')
    .query({ upsert: 'true' })
    .reply(200, { id: 99 })
    .put('/api/planner/scheduled-workouts/' + uid)
    .reply(503, { error: 'unavailable' });
  await expect(planner.schedule(w, date, 'intervals', false)).rejects.toThrow(
    'Intervals upload outcome is uncertain',
  );
  await expect(planner.schedule(w, date, 'intervals', false)).rejects.toThrow(
    'Intervals event 99 was saved, but its MetricCore scheduling record was not confirmed',
  );
  calls.done();
});

it.each(['work', 'reference'] as const)(
  'rejects automatic %s FTP rescheduling before any side effects',
  async (kind) => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    try {
      await expect(planner.update(kind, 225, true)).rejects.toThrow('FTP was not changed');
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  },
);

it('reports when an Intervals reference FTP update is not persisted in MetricCore', async () => {
  const calls = scope()
    .get('/api/planner/ftp')
    .reply(200, { reference_ftp: 250, working_ftp: 225 })
    .get('/api/integrations/intervals/config')
    .twice()
    .reply(200, { connected: true })
    .get('/api/integrations/intervals/profile')
    .reply(200, { profile: { id: 5, ftp: 250 } })
    .put('/api/integrations/intervals/profile/ftp', { ftp: 260 })
    .reply(200, {})
    .put('/api/planner/ftp', { reference_ftp: 260, working_ftp: 225 })
    .reply(503, { error: 'unavailable' });
  await expect(planner.update('reference', 260, false)).rejects.toThrow(
    'The Intervals reference FTP was updated, but its MetricCore update was not confirmed',
  );
  calls.done();
});

it('reports when a deleted Intervals workout remains unconfirmed in MetricCore', async () => {
  const calls = scope()
    .get('/api/integrations/intervals/config')
    .twice()
    .reply(200, { connected: true })
    .get('/api/integrations/intervals/events/99')
    .reply(200, { event: { id: 99, category: 'WORKOUT', start_date_local: date } })
    .delete('/api/integrations/intervals/events/99')
    .reply(200, {})
    .delete('/api/planner/scheduled-workouts/99')
    .reply(503, { error: 'unavailable' });
  await expect(planner.remove(99)).rejects.toThrow(
    'Intervals event 99 was deleted, but removal of its MetricCore scheduling record was not confirmed',
  );
  calls.done();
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
