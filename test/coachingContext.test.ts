import { afterEach, expect, it, vi } from 'vitest';
import nock from 'nock';
import { MetricCore } from '../src/adapters/metriccore.js';
import { Intervals } from '../src/adapters/intervals.js';
import { coachingContextOutput, getCoachingContext } from '../src/engine/coachingContext.js';
import { config } from './config.js';

const date = '2026-03-15';
const base = {
  as_of: date,
  history: { from: '2026-02-16', to: date },
  planning_horizon: { from: date, to: '2026-03-21' },
  strategy: {
    plan_id: 'hybrid',
    revision: 2,
    targets: { ftp_w: 260, weight_kg: null, body_comp: { target_weight_kg: 80 } },
  },
  readiness: { sleep_h: { value: 7, date, age_days: 0 }, soreness: null, recent_weights: [] },
  strength: { recent_sessions: [], weekly: [] },
  cycling: {
    planner_ftp: { reference_ftp: null, working_ftp: 225, updated_at: '2026-03-01' },
    manual_observations: [{ date: '2026-03-14', rpe: 7 }],
  },
  planning: {
    today: null,
    upcoming: [{ date, ride: { planned: true } }],
    recent_comparison: [],
    missing_dates: [],
  },
  data_quality: { duplicate_dates: [], invalid_records: [], limitations: [] },
};
const input = { date, history_days: 28, planning_days: 7, timezone: 'America/Los_Angeles' };

it('preserves explicit v2 sessions and compares provider events by identity, not date alone', async () => {
  const v2Plan = {
    date,
    version: 'DAY_PLAN v2',
    sessions: [
      {
        session_id: 'p1',
        sport: 'cycling',
        workout_link: { provider: 'intervals', uid: 'uid-1', event_id: 1 },
      },
      {
        session_id: 'p2',
        sport: 'cycling',
        workout_link: { provider: 'intervals', uid: 'uid-2', event_id: 2 },
      },
    ],
  };
  const actual = { date, session_id: 'a1', planned_session_id: 'p1', provider_activity: null };
  const strength = {
    session_id: 's1',
    sets: [{ set_id: 'set-1', recorded_name: 'Synthetic press', rir: 4, rir_at_least: true }],
  };
  const server = nock(config.METRICCORE_BASE_URL)
    .get('/api/training/coaching-context')
    .query(true)
    .reply(200, {
      ...base,
      strength: { ...base.strength, v2_sessions: [strength] },
      cycling: { ...base.cycling, v2_sessions: [actual], v2_sessions_truncated: false },
      planning: {
        ...base.planning,
        today: v2Plan,
        upcoming: [v2Plan],
        actual_sessions_v2: [actual],
      },
    })
    .get('/api/integrations/intervals/config')
    .times(4)
    .reply(200, { connected: true, athlete_id: 'synthetic', workout_type: 'WORKOUT' })
    .get('/api/integrations/intervals/profile')
    .query(true)
    .reply(200, { profile: { id: 1, ftp: 250 } })
    .get('/api/integrations/intervals/activities')
    .query(true)
    .reply(200, { items: [] })
    .get('/api/integrations/intervals/training-load')
    .query(true)
    .reply(200, { items: [] })
    .get('/api/integrations/intervals/events')
    .query(true)
    .reply(200, {
      items: [
        {
          id: 1,
          uid: 'uid-1',
          start_date_local: `${date}T08:00:00`,
          category: 'WORKOUT',
          type: 'Ride',
        },
        {
          id: 3,
          uid: 'other',
          start_date_local: `${date}T09:00:00`,
          category: 'WORKOUT',
          type: 'Ride',
        },
      ],
    });
  const result = await getCoachingContext(clients(), input);
  expect(result.planning.actual_sessions_v2).toEqual([actual]);
  expect(result.cycling.v2_sessions).toEqual([actual]);
  expect(result.strength.v2_sessions).toEqual([strength]);
  expect(result.planning.potential_discrepancies).toEqual(
    expect.arrayContaining([
      { date, event_id: 3, kind: 'external_event_without_explicit_v2_link' },
      { date, event_id: 2, kind: 'linked_v2_event_not_seen_on_plan_date' },
    ]),
  );
  expect(result.planning.potential_discrepancies).toHaveLength(2);
  expect(coachingContextOutput.parse(result).planning.actual_sessions_v2).toEqual([actual]);
  server.done();
});

function clients(c = config) {
  const metric = new MetricCore(c.METRICCORE_BASE_URL, async () => 'synthetic');
  return { metric, api: new Intervals(metric), c };
}
afterEach(() => {
  nock.cleanAll();
  vi.useRealTimers();
});

it('combines dated sources without future or ambiguously timed activities', async () => {
  const server = nock(config.METRICCORE_BASE_URL)
    .get('/api/training/coaching-context')
    .query({ date, history_days: '28', planning_days: '7', timezone: 'America/Los_Angeles' })
    .reply(200, base)
    .get('/api/integrations/intervals/config')
    .times(4)
    .reply(200, { connected: true, athlete_id: 'synthetic', workout_type: 'WORKOUT' })
    .get('/api/integrations/intervals/profile')
    .query({ allow_missing_ftp: 'true' })
    .reply(200, { profile: { id: 1, ftp: 250, indoor_ftp: 240 } })
    .get('/api/integrations/intervals/activities')
    .query({ from: '2026-02-14', to: '2026-03-17' })
    .reply(200, {
      items: [
        {
          id: 'inside',
          type: 'Ride',
          start_date: '2026-03-16T00:15:00Z',
          start_date_local: '2026-03-15T17:15:00',
          moving_time: 3600,
          icu_training_load: 45,
          icu_weighted_avg_watts: -1,
        },
        {
          id: 'future',
          type: 'Ride',
          start_date: '2026-03-16T08:00:00Z',
          start_date_local: '2026-03-16T01:00:00',
          moving_time: 3600,
        },
        { id: 'unknown', type: 'Ride', start_date_local: '2026-03-15T11:00:00', moving_time: 100 },
      ],
    })
    .get('/api/integrations/intervals/training-load')
    .query({ from: '2026-02-16', to: date })
    .reply(200, { items: [{ id: date, ctl: 60, atl: 70 }] })
    .get('/api/integrations/intervals/events')
    .query({ from: date, to: '2026-03-21' })
    .reply(200, {
      items: [{ id: 8, start_date_local: `${date}T08:00:00`, category: 'NOTE', type: 'Ride' }],
    });
  const result = await getCoachingContext(clients(), input);
  expect(coachingContextOutput.parse(result).strategy.targets.body_comp).toEqual({
    target_weight_kg: 80,
  });
  expect(result.reference).toMatchObject({
    date,
    timezone: 'America/Los_Angeles',
    timezone_source: 'request',
  });
  expect(result.cycling.recent_rides?.map((ride) => ride.id)).toEqual(['inside']);
  expect(result.cycling.recent_rides?.[0]).toMatchObject({ np_w: null });
  expect(result.cycling.weekly?.find((week) => week.week_start === '2026-03-09')).toMatchObject({
    activity_count: null,
    duration_seconds: null,
    training_load: null,
    incomplete: true,
  });
  expect(result.cycling.training_load).toMatchObject({ date, ctl: 60, atl: 70, form: -10 });
  expect(result.cycling.reference_ftp).toMatchObject({ value: 250, source: 'intervals_profile' });
  expect(result.cycling.working_ftp).toMatchObject({ value: 225, source: 'metriccore_planner' });
  expect(result.planning.potential_discrepancies).toContainEqual({
    date,
    event_id: null,
    kind: 'planned_ride_with_unconfirmed_event_only',
  });
  expect(result.cycling.scheduled_workouts?.[0]).toMatchObject({
    event_kind: 'possible_ride_note',
  });
  expect(result.data_quality).toMatchObject({
    activity_timestamps_missing: 1,
    invalid_activity_metrics: [{ activity_id: 'inside', field: 'icu_weighted_avg_watts' }],
    missing_observations: ['soreness'],
  });
  expect(server.isDone()).toBe(true);
});

it('prefers the stored planner reference FTP over the provider FTP', async () => {
  const server = nock(config.METRICCORE_BASE_URL)
    .get('/api/training/coaching-context')
    .query(true)
    .reply(200, {
      ...base,
      cycling: {
        ...base.cycling,
        planner_ftp: { reference_ftp: 240, working_ftp: 225, updated_at: '2026-03-01' },
      },
    })
    .get('/api/integrations/intervals/config')
    .times(4)
    .reply(200, { connected: true, athlete_id: 'synthetic', workout_type: 'WORKOUT' })
    .get('/api/integrations/intervals/profile')
    .query({ allow_missing_ftp: 'true' })
    .reply(200, { profile: { id: 1, ftp: 250 } })
    .get('/api/integrations/intervals/activities')
    .query(true)
    .reply(200, { items: [] })
    .get('/api/integrations/intervals/training-load')
    .query(true)
    .reply(200, { items: [] })
    .get('/api/integrations/intervals/events')
    .query(true)
    .reply(200, { items: [] });
  const result = await getCoachingContext(clients(), input);
  expect(result.cycling.reference_ftp).toMatchObject({
    value: 240,
    source: 'metriccore_planner',
    source_updated_at: '2026-03-01',
  });
  expect(server.isDone()).toBe(true);
});

it('returns MetricCore context when Intervals is disconnected', async () => {
  const server = nock(config.METRICCORE_BASE_URL)
    .get('/api/training/coaching-context')
    .query(true)
    .reply(200, {
      ...base,
      strategy: { ...base.strategy, targets: { ftp_w: null, weight_kg: null, body_comp: null } },
      cycling: {
        planner_ftp: { reference_ftp: null, working_ftp: null, updated_at: null },
        manual_observations: [],
      },
    })
    .get('/api/integrations/intervals/config')
    .times(4)
    .reply(200, { connected: false });
  const result = await getCoachingContext(clients(), input);
  expect(result.strategy.plan_id).toBe('hybrid');
  expect(result.cycling.reference_ftp).toBeNull();
  expect(result.cycling.working_ftp).toBeNull();
  expect(result.cycling.recent_rides).toBeNull();
  expect(result.planning.potential_discrepancies).toBeNull();
  expect(result.data_quality.unavailable_sources).toHaveLength(4);
  expect(server.isDone()).toBe(true);
});

it('preserves indoor FTP when reference FTP is missing and reports a partial source failure', async () => {
  const server = nock(config.METRICCORE_BASE_URL)
    .get('/api/training/coaching-context')
    .query(true)
    .reply(200, {
      ...base,
      cycling: {
        planner_ftp: { reference_ftp: null, working_ftp: null, updated_at: null },
        manual_observations: [],
      },
    })
    .get('/api/integrations/intervals/config')
    .times(4)
    .reply(200, { connected: true, athlete_id: 'synthetic', workout_type: 'WORKOUT' })
    .get('/api/integrations/intervals/profile')
    .query({ allow_missing_ftp: 'true' })
    .reply(200, { profile: { id: 1, ftp: null, indoor_ftp: 200 } })
    .get('/api/integrations/intervals/activities')
    .query(true)
    .reply(200, { items: [] })
    .get('/api/integrations/intervals/training-load')
    .query(true)
    .reply(502, {})
    .get('/api/integrations/intervals/events')
    .query(true)
    .reply(200, { items: [] });
  const result = await getCoachingContext(clients(), input);
  expect(result.cycling).toMatchObject({
    reference_ftp: null,
    working_ftp: null,
    indoor_ftp: 200,
    recent_rides: [],
    training_load: null,
  });
  expect(result.data_quality.unavailable_sources).toHaveLength(1);
  expect(result.data_quality.unavailable_sources[0]?.source).toBe('intervals_training_load');
  expect(server.isDone()).toBe(true);
});

it('uses the requested timezone for the default date across midnight', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-03-16T00:30:00Z'));
  nock(config.METRICCORE_BASE_URL)
    .get('/api/training/coaching-context')
    .query({ date, history_days: '28', planning_days: '7', timezone: 'America/Los_Angeles' })
    .reply(200, base)
    .get('/api/integrations/intervals/config')
    .times(4)
    .reply(200, { connected: false });
  const result = await getCoachingContext(clients(), {
    history_days: 28,
    planning_days: 7,
    timezone: 'America/Los_Angeles',
  });
  expect(result.reference.date).toBe(date);
});

it('preserves authorized health separately when Intervals is disconnected', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-03-15T20:00:00Z'));
  const healthConfig = {
    ...config,
    METRICCORE_SCOPES: [...config.METRICCORE_SCOPES, 'health:read'],
  };
  const health = {
    sharing_enabled: true as const,
    providers: [
      {
        provider: 'apple_health',
        timezone: input.timezone,
        items: [
          {
            date,
            timezone: input.timezone,
            measurements: [
              {
                metric: 'hrv_sdnn',
                value: 48,
                unit: 'ms',
                aggregation_method: 'median',
                observation_count: 2,
                sources: [{ name: 'Apple Watch', bundle_identifier: 'example.bundle' }],
                coverage: 'complete',
                latest_measurement_at: `${date}T05:30:00Z`,
                missing: false,
                stale: false,
              },
            ],
            missing: ['sleep_analysis'],
            stale: [],
          },
        ],
      },
    ],
  };
  const server = nock(config.METRICCORE_BASE_URL)
    .get('/api/training/coaching-context')
    .query(true)
    .reply(200, {
      ...base,
      readiness: {
        ...base.readiness,
        sleep_h: { value: 6, date, age_days: 0, source: 'manual' },
        recent_weights: [{ value: 79, date, source: 'manual' }],
        energy: { value: 'good', date },
      },
      health,
    })
    .get('/api/integrations/intervals/config')
    .times(4)
    .reply(200, { connected: false });

  const result = await getCoachingContext(clients(healthConfig), input);
  expect(result.health).toEqual(health);
  expect(result.readiness).toMatchObject({
    sleep_h: { value: 6, source: 'manual' },
    recent_weights: [{ value: 79, source: 'manual' }],
    energy: { value: 'good' },
  });
  expect(result.data_quality.health).toEqual({
    status: 'current_observations',
    has_current_observations: true,
    has_partial_observations: false,
    has_stale_observations: false,
  });
  expect(result.data_quality.unavailable_sources).toHaveLength(4);
  expect(server.isDone()).toBe(true);
});

it('does not infer consent or fetch historical health when the backend omits it', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-03-16T00:30:00Z'));
  const healthConfig = {
    ...config,
    METRICCORE_SCOPES: [...config.METRICCORE_SCOPES, 'health:read'],
  };
  const historicalDate = '2026-03-14';
  const server = nock(config.METRICCORE_BASE_URL)
    .get('/api/training/coaching-context')
    .query({
      date: historicalDate,
      history_days: '28',
      planning_days: '7',
      timezone: input.timezone,
    })
    .reply(200, {
      ...base,
      as_of: historicalDate,
      history: { ...base.history, to: historicalDate },
      planning_horizon: { ...base.planning_horizon, from: historicalDate },
    })
    .get('/api/integrations/intervals/config')
    .times(4)
    .reply(200, { connected: false });
  const result = await getCoachingContext(clients(healthConfig), {
    ...input,
    date: historicalDate,
  });
  expect(result).not.toHaveProperty('health');
  expect(result.data_quality.health).toMatchObject({
    status: 'historical_reference_not_included',
    has_current_observations: false,
    has_partial_observations: false,
    has_stale_observations: false,
  });
  expect(server.isDone()).toBe(true);
});

it('distinguishes local opt-out and unspecified backend availability without inventing health data', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-03-15T20:00:00Z'));
  const server = nock(config.METRICCORE_BASE_URL)
    .get('/api/training/coaching-context')
    .query(true)
    .reply(200, {
      ...base,
      health: {
        sharing_enabled: true,
        providers: [{ provider: 'apple_health', timezone: input.timezone, items: [] }],
      },
    })
    .get('/api/integrations/intervals/config')
    .times(4)
    .reply(200, { connected: false });
  const result = await getCoachingContext(clients(), input);
  expect(result).not.toHaveProperty('health');
  expect(result.data_quality.health.status).toBe('not_configured');
  expect(server.isDone()).toBe(true);
});
