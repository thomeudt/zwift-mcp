import { expect, it, vi } from 'vitest';
import nock from 'nock';
import { MetricCore } from '../src/adapters/metriccore.js';
import { Intervals } from '../src/adapters/intervals.js';
import { startPlanningInterview } from '../src/engine/planningInterview.js';
import { config } from './config.js';

const today = '2026-03-10';
const phase = { name: 'Base', start_date: '2026-03-01', end_date: '2026-04-01' };
const render = (data: Record<string, unknown>) =>
  Object.entries(data)
    .map(([key, value]) => `\`\`\`json metriccore:${key}\n${JSON.stringify(value)}\n\`\`\``)
    .join('\n\n');
const response = (data: Record<string, unknown>) => ({
  plan_id: 'p1',
  version: 3,
  label: 'Plan',
  created_at: '2026-03-01 10:00:00',
  markdown: render(data),
});
const data = (template: boolean, phases: unknown[] = []) => ({
  meta: { template },
  training: { macrocycle: phases },
  goals: {
    performance: {
      bike: { ftp_target_W: 300 },
      competitions: [{ name: 'Race', date: '2026-05-01' }],
    },
  },
});
const context = (token: string) => {
  const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => token);
  return { metric, api: new Intervals(metric), today };
};
function mocks(token: string, value: Record<string, unknown>, connected = true) {
  const scope = nock(config.METRICCORE_BASE_URL, {
    reqheaders: { authorization: `Bearer ${token}` },
  })
    .get('/api/training/masterplan')
    .query(true)
    .reply(200, value)
    .get('/api/planner/ftp')
    .reply(200, { reference_ftp: 240, working_ftp: 230 })
    .get('/api/actuals')
    .query(true)
    .reply(200, {
      items: [{ id: 1, date: today, data: { date: today, gym: { done: true } } }],
      pagination: { hasMore: false, nextOffset: null },
    })
    .get('/api/integrations/intervals/config')
    .twice()
    .reply(200, { connected });
  if (connected)
    scope
      .get('/api/integrations/intervals/profile')
      .reply(200, { profile: { id: 1, ftp: 240 } })
      .get('/api/integrations/intervals/activities')
      .query(true)
      .reply(200, {
        items: [
          { id: 1, start_date_local: '2026-03-09T10:00:00', type: 'Ride', moving_time: 3600 },
        ],
      });
  return scope;
}

it('treats template values as non-personal, chooses initial and orders missing topics', async () => {
  const scope = mocks('one', response(data(true, [phase])));
  const result = await startPlanningInterview(context('one'), {});
  expect(result.mode).toBe('initial');
  expect(result.known).toMatchObject({
    masterplan: { template: true, plan_id: 'p1', version: 3 },
    goals: null,
    events: null,
    current_phase: null,
    ftp: { planner: { reference_ftp: 240 }, intervals: { watts: 240 } },
    training: {
      period: { from: '2026-02-11', to: today },
      rides: { count: 1, duration_seconds: 3600 },
      gym: { recorded_sessions: 1 },
    },
  });
  expect(result.missing.map((x) => x.topic)).toEqual([
    'goals',
    'events',
    'history',
    'availability',
    'equipment',
    'limitations',
    'preferences',
    'start',
  ]);
  scope.done();
});

it('selects change for an existing plan and respects explicit mode and request', async () => {
  const value = response(data(false, [phase]));
  const one = mocks('one', value);
  const result = await startPlanningInterview(context('one'), {
    request: 'Zwei Wochen weniger Zeit',
  });
  expect(result).toMatchObject({ mode: 'change', known: { current_phase: { value: phase } } });
  expect(result.missing.map((x) => x.topic)).toEqual(['period', 'priorities']);
  one.done();
  const two = mocks('one', value);
  expect((await startPlanningInterview(context('one'), { mode: 'initial' })).mode).toBe('initial');
  two.done();
});

it('does not present an expired phase as active and keeps an existing plan in change mode', async () => {
  const scope = mocks('one', response(data(false, [{ ...phase, end_date: '2026-03-05' }])));
  const result = await startPlanningInterview(context('one'), {});
  expect(result.mode).toBe('change');
  expect(result.known.current_phase).toBeNull();
  expect(result.missing.at(-1)?.topic).toBe('current_phase');
  scope.done();
});

it('chooses initial when an individualized plan has no phases', async () => {
  const scope = mocks('one', response(data(false)));
  const result = await startPlanningInterview(context('one'), {});
  expect(result.mode).toBe('initial');
  expect(result.known.goals).not.toBeNull();
  expect(result.missing[0]?.question).toContain('bereits bekannten Ziele');
  expect(result.missing.some((item) => item.topic === 'current_phase')).toBe(false);
  scope.done();
});

it('does not treat empty goal containers as known goals', async () => {
  const scope = mocks(
    'one',
    response({
      meta: { template: false },
      training: { macrocycle: [] },
      goals: { performance: { competitions: [] } },
    }),
  );
  const result = await startPlanningInterview(context('one'), {});
  expect(result.known.goals).toBeNull();
  expect(result.known.events).toBeNull();
  expect(result.missing[0]?.question).toContain('wichtigstes Ziel');
  scope.done();
});

it('does not guess the mode when the masterplan is unavailable', async () => {
  const scope = nock(config.METRICCORE_BASE_URL, {
    reqheaders: { authorization: 'Bearer one' },
  })
    .get('/api/training/masterplan')
    .query(true)
    .reply(503, {})
    .get('/api/planner/ftp')
    .reply(200, { reference_ftp: null, working_ftp: null })
    .get('/api/actuals')
    .query(true)
    .reply(200, { items: [], pagination: { hasMore: false, nextOffset: null } })
    .get('/api/integrations/intervals/config')
    .twice()
    .reply(200, { connected: false });
  const result = await startPlanningInterview(context('one'), {});
  expect(result.mode).toBeNull();
  expect(result.known.masterplan).toBeNull();
  expect(result.guide.mode_selection).toContain('nicht raten');
  expect(result.unavailable_sources.some((item) => item.source === 'MetricCore Masterplan')).toBe(
    true,
  );
  scope.done();
});

it('returns remaining sources when Intervals is disconnected', async () => {
  const scope = mocks('one', response(data(false, [phase])), false);
  const result = await startPlanningInterview(context('one'), {});
  expect(result.known.training.rides).toBeNull();
  expect(result.known.training.gym?.recorded_sessions).toBe(1);
  expect(result.known.ftp?.planner?.working_ftp).toBe(230);
  expect(result.unavailable_sources.map((x) => x.source)).toEqual([
    'Intervals.icu Profil',
    'Intervals.icu Aktivitäten',
  ]);
  scope.done();
});

it('keeps delegated users separate and issues only GET requests', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  const first = mocks('one', response(data(false, [phase])));
  const second = mocks('two', response(data(true)));
  try {
    const a = await startPlanningInterview(context('one'), {});
    const b = await startPlanningInterview(context('two'), {});
    expect(a.known.goals).not.toBeNull();
    expect(b.known.goals).toBeNull();
    expect(a.mode).toBe('change');
    expect(b.mode).toBe('initial');
    expect(fetchSpy.mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
    first.done();
    second.done();
  } finally {
    fetchSpy.mockRestore();
  }
});
