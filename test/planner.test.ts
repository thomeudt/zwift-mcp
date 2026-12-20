import { it, expect } from 'vitest';
import nock from 'nock';
import { Planner } from '../src/mcp/planner.js';
import { week, serialize } from '../src/mcp/context.js';
import { Intervals } from '../src/adapters/intervals.js';
import { Store } from '../src/store/db.js';
import { config } from './config.js';

it('rescales future owned events from original targets, isolates resources and warns on FTP changes', async () => {
  const db = new Store(config);
  const planner = new Planner(db, 'one', new Intervals(config, db, 'one'));
  const other = new Planner(db, 'two', new Intervals(config, db, 'two'));
  const root = '/api/v1/athlete/i123';
  const date = '2026-03-10';
  const w = { name: 'Z2', steps: [{ type: 'steady' as const, sec: 120, power: 0.7 }] };
  const local = await planner.schedule(w, date, 'local', false);
  expect(() => other.read(local.workout_id)).toThrow('not found');
  let uid = '';
  const remote = nock('https://intervals.icu')
    .get(root)
    .reply(200, { weight: 78 })
    .get(root + '/sport-settings/Ride')
    .reply(200, { id: 5, ftp: 250 })
    .post(root + '/events?upsertOnUid=true', (body) => {
      uid = body.uid;
      return body.file_contents.includes('Power="0.7"');
    })
    .reply(200, { id: 99 });
  await planner.schedule(w, date, 'intervals', true);
  remote.done();
  expect(await planner.update('work', 225, false, '2026-03-09')).toMatchObject({
    reference_ftp: 250,
    working_ftp: 225,
    factor: 0.9,
    updated: [],
  });
  const scaled = await planner.schedule(w, date, 'local', true);
  expect(planner.read(scaled.workout_id).xml).toContain('Power="0.63"');
  expect(planner.read(local.workout_id).xml).toContain('Power="0.7"');
  const changes = nock('https://intervals.icu')
    .get(root + '/events')
    .query({ oldest: date, newest: date, category: 'WORKOUT' })
    .reply(200, [{ id: 99, uid, category: 'WORKOUT', start_date_local: date + 'T00:00:00' }])
    .post(
      root + '/events?upsertOnUid=true',
      (body) => body.uid === uid && body.file_contents.includes('Power="0.84"'),
    )
    .reply(200, { id: 99 });
  expect(await planner.update('work', 300, true, '2026-03-09')).toMatchObject({
    updated: [99],
    warning: expect.any(String),
  });
  changes.done();
  const skipped = nock('https://intervals.icu')
    .get(root + '/events')
    .query(true)
    .reply(200, []);
  expect(await planner.update('work', 275, true, '2026-03-09')).toMatchObject({ skipped: [99] });
  skipped.done();
  const reference = nock('https://intervals.icu')
    .get(root)
    .reply(200, {})
    .get(root + '/sport-settings/Ride')
    .reply(200, { id: 5, ftp: 250 })
    .put(root + '/sport-settings/5', { ftp: 275 })
    .reply(200, { ftp: 275 });
  expect(await planner.update('reference', 275, false, date)).toMatchObject({
    factor: 1,
    reminder: expect.stringContaining('Zwift'),
  });
  reference.done();
  db.db.close();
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
