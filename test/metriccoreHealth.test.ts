import { afterEach, expect, it, vi } from 'vitest';
import nock from 'nock';
import { MetricCore } from '../src/adapters/metriccore.js';
import { config } from './config.js';

const date = '2027-01-02';
const base = {
  as_of: date,
  history: { from: '2026-12-27', to: date },
  planning_horizon: { from: date, to: '2027-01-08' },
  strategy: {
    plan_id: null,
    revision: null,
    targets: { ftp_w: null, weight_kg: null, body_comp: null },
  },
  readiness: { sleep_h: null, recent_weights: [] },
  strength: {},
  cycling: {
    planner_ftp: { reference_ftp: null, working_ftp: null, updated_at: null },
    manual_observations: [],
  },
  planning: { today: null, upcoming: [], recent_comparison: [], missing_dates: [] },
  data_quality: { duplicate_dates: [], invalid_records: [], limitations: [] },
};
const health = {
  sharing_enabled: true,
  providers: [
    {
      provider: 'apple_health',
      timezone: 'Europe/Berlin',
      items: [
        {
          date,
          timezone: 'Europe/Berlin',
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

function client() {
  return new MetricCore(config.METRICCORE_BASE_URL, async () => 'synthetic');
}

afterEach(() => {
  nock.cleanAll();
  vi.useRealTimers();
});

it('preserves valid health, reports unknown field names, and discards their values', async () => {
  const server = nock(config.METRICCORE_BASE_URL)
    .get('/api/training/coaching-context')
    .query(true)
    .reply(200, {
      ...base,
      private_account: 'private-account',
      health: {
        ...health,
        sync_epoch: 'private-epoch',
        providers: [
          {
            ...health.providers[0],
            items: [
              {
                ...health.providers[0]!.items[0],
                raw_observation: 'private-observation',
                measurements: [
                  {
                    ...health.providers[0]!.items[0]!.measurements[0],
                    external_id: 'private-external-id',
                  },
                ],
              },
            ],
          },
        ],
      },
    });
  const result = await client().coachingContext(date, 7, 7, 'Europe/Berlin');
  expect(result.health).toEqual(health);
  expect(result.healthSectionStatus).toBe('available');
  expect(result.data_quality.ignored_health_fields).toEqual([
    'health.providers[].items[].measurements[].external_id',
    'health.providers[].items[].raw_observation',
    'health.sync_epoch',
  ]);
  const serialized = JSON.stringify(result);
  for (const secret of [
    'private-account',
    'private-epoch',
    'private-observation',
    'private-external-id',
  ])
    expect(serialized).not.toContain(secret);
  expect(server.isDone()).toBe(true);
});

it('omits only an invalid daily series and reports why', async () => {
  const server = nock(config.METRICCORE_BASE_URL)
    .get('/api/training/coaching-context')
    .query(true)
    .reply(200, {
      ...base,
      daily_series: {
        schema_version: '1.0',
        columns: [{ key: 'date' }, { key: 'date' }],
        rows: [[date, date]],
      },
    });
  const result = await client().coachingContext(date, 7, 7, 'Europe/Berlin');
  expect(result).not.toHaveProperty('daily_series');
  expect(result.as_of).toBe(date);
  expect(result.data_quality.limitations).toContain(
    'MetricCore daily_series was omitted because it failed validation.',
  );
  expect(server.isDone()).toBe(true);
});

it('drops malformed health without dropping valid coaching context or exposing payload values', async () => {
  const server = nock(config.METRICCORE_BASE_URL)
    .get('/api/training/coaching-context')
    .query(true)
    .reply(200, {
      ...base,
      health: {
        sharing_enabled: true,
        private_payload: 'private-health-value',
        providers: [
          {
            provider: 'apple_health',
            timezone: 'Europe/Berlin',
            items: [
              {
                date,
                timezone: 'Europe/Berlin',
                measurements: [
                  {
                    metric: 'hrv_sdnn',
                    value: 48,
                    unit: 'bpm',
                    aggregation_method: 'median',
                  },
                ],
                missing: [],
                stale: [],
              },
            ],
          },
        ],
      },
    });
  const result = await client().coachingContext(date, 7, 7, 'Europe/Berlin');
  expect(result.as_of).toBe(date);
  expect(result).not.toHaveProperty('health');
  expect(result.healthSectionStatus).toBe('invalid');
  expect(result.data_quality.limitations).toContain(
    'Health observations were omitted because the upstream health section was invalid.',
  );
  expect(JSON.stringify(result)).not.toContain('private-health-value');
  expect(server.isDone()).toBe(true);
});

it('does not cache health across calls when sharing is revoked', async () => {
  const metric = client();
  const server = nock(config.METRICCORE_BASE_URL)
    .get('/api/training/coaching-context')
    .query(true)
    .reply(200, { ...base, health })
    .get('/api/training/coaching-context')
    .query(true)
    .reply(200, base);
  const first = await metric.coachingContext(date, 7, 7, 'Europe/Berlin');
  const second = await metric.coachingContext(date, 7, 7, 'Europe/Berlin');
  expect(first.health).toEqual(health);
  expect(second).not.toHaveProperty('health');
  expect(second.healthSectionStatus).toBe('omitted');
  expect(server.isDone()).toBe(true);
});
