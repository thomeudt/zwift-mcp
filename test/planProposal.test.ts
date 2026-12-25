import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import nock from 'nock';
import { MetricCore } from '../src/adapters/metriccore.js';
import { dailyPlan } from '../src/engine/dailyPlan.js';
import { comparableTraining, proposePlan, proposalText } from '../src/engine/planProposal.js';
import { config } from './config.js';

const plan = dailyPlan.parse(JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8')));
const training = (date: string, session: string, exercises: string[]) => ({
  date,
  data: {
    gym: {
      done: true,
      session_type: session,
      sets: exercises.map((exercise) => ({ exercise, reps: 8, load: 40 })),
    },
  },
});
it('selects latest matching session before maximum shared exercises, without irrelevant fields', () => {
  const rows = [
    training('2026-12-19', 'Other', ['Row', 'Squat']),
    training('2026-12-17', 'A', ['Press']),
    training('2026-12-18', 'A', ['Row']),
    training('2026-12-20', 'A', ['Row']),
  ];
  expect(comparableTraining(plan, rows)).toEqual({
    date: '2026-12-18',
    session_type: 'A',
    sets: [{ exercise: 'Row', reps: '8', load: '40', RIR: '' }],
  });
  expect(comparableTraining(plan, [rows[0]!])?.date).toBe('2026-12-19');
  expect(comparableTraining(plan, [training('2026-12-19', 'B', ['Other'])])).toBeNull();
});
it('returns a text fallback and does not write when proposing a new plan', async () => {
  const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => 'test');
  const calls = nock(config.METRICCORE_BASE_URL)
    .get(`/api/daily-plans/${plan.date}`)
    .reply(200, { plan: null, revision: 0 })
    .get('/api/actuals')
    .query(true)
    .reply(200, { items: [], pagination: { hasMore: false, nextOffset: null } });
  const result = await proposePlan(metric, plan, 0, 'Training');
  expect(result).toMatchObject({
    proposal: plan,
    current: { plan: null, revision: 0 },
    comparable: null,
  });
  expect(proposalText(result)).toContain('Kein vergleichbares Training gefunden');
  expect(proposalText(result)).toContain('Row');
  expect(proposalText(result)).toContain('Nichts gespeichert');
  calls.done();
});
it('rejects stale revisions before querying any history', async () => {
  const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => 'test');
  const scope = nock(config.METRICCORE_BASE_URL)
    .get(`/api/daily-plans/${plan.date}`)
    .reply(200, { plan, revision: 2 });
  const read = vi.spyOn(metric, 'actualsInRange');
  await expect(proposePlan(metric, plan, 1, 'Training')).rejects.toThrow('changed');
  expect(read).not.toHaveBeenCalled();
  scope.done();
});
it('reads every page with the requesting user token and finds the latest matching session', async () => {
  const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => 'user-one');
  const scope = nock(config.METRICCORE_BASE_URL, {
    reqheaders: { authorization: 'Bearer user-one' },
  })
    .get(`/api/daily-plans/${plan.date}`)
    .reply(200, { plan: null, revision: 0 })
    .get('/api/actuals')
    .query({ from: '2026-06-23', to: plan.date, limit: '100', offset: '0' })
    .reply(200, {
      items: [
        {
          id: 1,
          date: '2026-12-19',
          data: {
            date: '2026-12-19',
            gym: { done: true, session_type: 'B', sets: [{ exercise: 'Row' }] },
          },
        },
      ],
      pagination: { hasMore: true, nextOffset: 100 },
    })
    .get('/api/actuals')
    .query({ from: '2026-06-23', to: plan.date, limit: '100', offset: '100' })
    .reply(200, {
      items: [
        {
          id: 2,
          date: '2026-12-18',
          data: {
            date: '2026-12-18',
            gym: { done: true, session_type: 'A', sets: [{ exercise: 'Row' }] },
          },
        },
      ],
      pagination: { hasMore: false, nextOffset: null },
    });
  const result = await proposePlan(metric, plan, 0, 'Training');
  expect(result.comparable?.date).toBe('2026-12-18');
  scope.done();
});
it('uses each user’s delegated token for both plan and training history', async () => {
  const one = new MetricCore(config.METRICCORE_BASE_URL, async () => 'user-one');
  const two = new MetricCore(config.METRICCORE_BASE_URL, async () => 'user-two');
  const scopes = ['user-one', 'user-two'].map((token, index) =>
    nock(config.METRICCORE_BASE_URL, { reqheaders: { authorization: `Bearer ${token}` } })
      .get(`/api/daily-plans/${plan.date}`)
      .reply(200, { plan: null, revision: 0 })
      .get('/api/actuals')
      .query(true)
      .reply(200, {
        items: index
          ? []
          : [
              {
                id: 1,
                date: '2026-12-19',
                data: {
                  date: '2026-12-19',
                  gym: { done: true, session_type: 'A', sets: [{ exercise: 'Row' }] },
                },
              },
            ],
        pagination: { hasMore: false, nextOffset: null },
      }),
  );
  expect((await proposePlan(one, plan, 0, 'Training')).comparable?.date).toBe('2026-12-19');
  expect((await proposePlan(two, plan, 0, 'Training')).comparable).toBeNull();
  scopes.forEach((scope) => scope.done());
});
