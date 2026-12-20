import { it, expect } from 'vitest';
import nock from 'nock';
import { Intervals, importedRide } from '../src/adapters/intervals.js';
import { MetricCore } from '../src/adapters/metriccore.js';
import { Store } from '../src/store/db.js';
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
const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => 'google');
function api() {
  return nock(config.METRICCORE_BASE_URL, { reqheaders: { authorization: 'Bearer google' } });
}
it('pages to the requested date, preserves sets and strips computed gym volume', async () => {
  const store = new Store(config);
  const intervals = new Intervals(config, store, '1');
  nock('https://intervals.icu')
    .get('/api/v1/activity/i42')
    .basicAuth({ user: 'API_KEY', pass: 'test' })
    .reply(200, {
      id: 'i42',
      start_date_local: date + 'T12:00:00',
      type: 'VirtualRide',
      name: 'Zwift',
      moving_time: 1800,
      icu_weighted_avg_watts: 189,
      average_heartrate: 134,
      average_cadence: 88,
      decoupling: 0,
    });
  const ride = importedRide(await intervals.activity('i42'));
  const calls = api()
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
  await expect(new Intervals(config, store, '2').activity('i42')).rejects.toThrow('No Intervals');
  store.db.close();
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
it('retries workout upserts with the same uid on transient errors', async () => {
  const store = new Store(config);
  const path = '/api/v1/athlete/i123/events?upsertOnUid=true';
  const calls = nock('https://intervals.icu')
    .post(path)
    .reply(429)
    .post(path)
    .reply(503)
    .post(path, {
      uid: 'stable',
      category: 'WORKOUT',
      start_date_local: date + 'T00:00:00',
      type: 'VirtualRide',
      name: 'Ride',
      filename: 'workout.zwo',
      file_contents: '<xml/>',
    })
    .reply(200, { id: 9 });
  expect(
    await new Intervals(config, store, '1').schedule('stable', date, 'Ride', '<xml/>'),
  ).toEqual({ id: 9 });
  calls.done();
  store.db.close();
});
