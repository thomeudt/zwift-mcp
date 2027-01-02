import { expect, it } from 'vitest';
import {
  coachingHealthContextSchema,
  dailySeriesSchema,
  healthContextState,
} from '../src/engine/healthContext.js';

const source = { name: 'Apple Watch', bundle_identifier: 'example.bundle', version: '1' };
const common = {
  observation_count: 2,
  sources: [source],
  coverage: 'complete',
  latest_measurement_at: '2027-01-02T05:30:00Z',
  missing: false,
  stale: false,
} as const;
const measurements = [
  { ...common, metric: 'hrv_sdnn', value: 48, unit: 'ms', aggregation_method: 'median' },
  {
    ...common,
    metric: 'resting_heart_rate',
    value: 52,
    unit: 'bpm',
    aggregation_method: 'latest',
  },
  {
    ...common,
    metric: 'respiratory_rate',
    value: 14,
    unit: 'breaths/min',
    aggregation_method: 'median',
  },
  { ...common, metric: 'body_mass', value: 80, unit: 'kg', aggregation_method: 'latest' },
  {
    ...common,
    metric: 'sleep_analysis',
    value: 6.5,
    unit: 'h',
    aggregation_method: 'union_overlapping_asleep_intervals',
    window_type: 'overnight',
    window_start: '2027-01-01T18:00:00Z',
    window_end: '2027-01-02T12:00:00Z',
  },
  {
    ...common,
    metric: 'sleep_analysis',
    value: 7,
    unit: 'h',
    aggregation_method: 'union_overlapping_asleep_intervals',
    window_type: 'calendar_day',
    window_start: '2027-01-02T00:00:00Z',
    window_end: '2027-01-03T00:00:00Z',
    coverage: 'partial',
    stale: true,
  },
] as const;
const day = {
  date: '2027-01-02',
  timezone: 'Europe/Berlin',
  measurements,
  missing: [],
  stale: ['sleep_analysis'],
};

it('forwards allowlisted new body aggregates without raw fields and recognizes aggregate-only coverage', () => {
  const parsed = coachingHealthContextSchema.parse({
    sharing_enabled: true,
    providers: [
      {
        provider: 'apple_health',
        timezone: 'UTC',
        items: [],
        body_composition: {
          body_mass_kg: null,
          body_fat_percent: 20,
          resting_heart_rate_bpm: null,
          heart_rate_recovery_one_minute_bpm: null,
          raw_sample_uuid: 'private-sample',
        },
        data_quality: {
          sample_counts: {},
          sources: { body_fat_percent: [{ ...source, raw_sample_uuid: 'private-source-sample' }] },
          latest_by_metric: { body_fat_percent: '2027-01-02T05:30:00Z' },
          latest_measurement_at: '2027-01-02T05:30:00Z',
          sleep_stage_conflict: false,
          night_has_sleep_intervals: false,
          stale: false,
        },
      },
    ],
  });

  expect(parsed.providers[0]?.body_composition?.body_fat_percent).toBe(20);
  expect(JSON.stringify(parsed)).not.toContain('private-sample');
  expect(JSON.stringify(parsed)).not.toContain('private-source-sample');
  expect(parsed.providers[0]?.data_quality?.sources?.body_fat_percent).toEqual([source]);
  expect(parsed.providers[0]?.data_quality?.latest_by_metric?.body_fat_percent).toBe(
    '2027-01-02T05:30:00Z',
  );
  expect(healthContextState(parsed, true, false, false).status).toBe('current_observations');
});

it('validates per-metric activity units rather than accepting another supported unit', () => {
  const item = {
    value: null,
    observed_value: 30,
    unit: 'count',
    coverage: 'partial',
    captured_interval_fraction: 0.1,
    sample_count: 1,
    excluded_sample_count: 0,
    sources: [source],
    aggregation_method: 'single_source_non_overlapping_intervals',
    period_status: 'completed',
    value_semantics: 'recorded_amount',
    source_category: 'watch',
    measurement_count: 1,
  };
  const activity = {
    steps_total: item,
    flights_climbed: item,
    active_energy_kcal: { ...item, unit: 'kcal' },
    basal_energy_kcal: { ...item, unit: 'kcal' },
    walking_running_distance_m: { ...item, unit: 'm' },
  };
  const context = {
    sharing_enabled: true,
    providers: [{ provider: 'apple_health', timezone: 'UTC', items: [], activity }],
  };
  expect(coachingHealthContextSchema.safeParse(context).success).toBe(true);
  expect(
    coachingHealthContextSchema.parse(context).providers[0]?.activity?.steps_total,
  ).toMatchObject({
    period_status: 'completed',
    value_semantics: 'recorded_amount',
    source_category: 'watch',
    measurement_count: 1,
  });
  const wrong = { ...activity, steps_total: { ...item, unit: 'kcal' } };
  expect(
    coachingHealthContextSchema.safeParse({
      ...context,
      providers: [{ ...context.providers[0], activity: wrong }],
    }).success,
  ).toBe(false);
});
it('preserves supported measurements, sleep windows, providers and quality fields', () => {
  const parsed = coachingHealthContextSchema.parse({
    sharing_enabled: true,
    providers: [
      { provider: 'apple_health', timezone: 'Europe/Berlin', items: [day] },
      { provider: 'future_provider', timezone: 'UTC', items: [] },
    ],
  });
  expect(parsed.providers).toHaveLength(2);
  const parsedItems = parsed.providers[0]?.items ?? [];
  expect(parsedItems[0]?.measurements).toHaveLength(6);
  expect(
    parsedItems[0]?.measurements
      .slice(-2)
      .map((item) => (item.metric === 'sleep_analysis' ? item.window_type : undefined)),
  ).toEqual(['overnight', 'calendar_day']);
  expect(parsedItems[0]?.measurements[5]).toMatchObject({
    coverage: 'partial',
    stale: true,
  });
});

it('discards unallowlisted sensitive properties at every health-object level', () => {
  const parsed = coachingHealthContextSchema.parse({
    sharing_enabled: true,
    account_id: 'private-account',
    providers: [
      {
        provider: 'apple_health',
        timezone: 'Europe/Berlin',
        sync_epoch: 'private-epoch',
        items: [
          {
            ...day,
            raw_payload: { sample_uuid: 'private-sample' },
            measurements: [
              {
                ...measurements[0],
                external_id: 'private-sample',
                raw_healthkit_sample: { value: 999 },
                sources: [{ ...source, private_metadata: 'not-exposed' }],
              },
            ],
          },
        ],
      },
    ],
  });
  const serialized = JSON.stringify(parsed);
  for (const secret of ['private-account', 'private-epoch', 'private-sample', '999', 'not-exposed'])
    expect(serialized).not.toContain(secret);
});

it.each([
  ['hrv_sdnn', 'bpm', 'median'],
  ['resting_heart_rate', 'ms', 'latest'],
  ['respiratory_rate', 'breaths/min', 'latest'],
  ['body_mass', 'kg', 'median'],
] as const)(
  'rejects invalid metric/unit/aggregation combination %s %s %s',
  (metric, unit, aggregation_method) => {
    expect(() =>
      coachingHealthContextSchema.parse({
        sharing_enabled: true,
        providers: [
          {
            provider: 'apple_health',
            timezone: 'Europe/Berlin',
            items: [
              {
                ...day,
                measurements: [{ ...measurements[0], metric, unit, aggregation_method }],
              },
            ],
          },
        ],
      }),
    ).toThrow();
  },
);

it('round-trips full synthetic 7, 28 and 90 day windows without truncating observations', () => {
  const sizes: number[] = [];
  for (const days of [7, 28, 90]) {
    const items = Array.from({ length: days }, (_, offset) => {
      const date = new Date(Date.UTC(2027, 0, 2 - offset)).toISOString().slice(0, 10);
      return { ...day, date };
    });
    const context = coachingHealthContextSchema.parse({
      sharing_enabled: true,
      providers: [{ provider: 'apple_health', timezone: 'Europe/Berlin', items }],
    });
    const serialized = JSON.stringify(context);
    const restored = coachingHealthContextSchema.parse(JSON.parse(serialized));
    const restoredItems = restored.providers[0]?.items ?? [];
    expect(restoredItems).toHaveLength(days);
    expect(restoredItems.flatMap((item) => item.measurements)).toHaveLength(days * 6);
    sizes.push(Buffer.byteLength(serialized));
  }
  expect(sizes[0]).toBeLessThan(sizes[1]!);
  expect(sizes[1]).toBeLessThan(sizes[2]!);
});

it('distinguishes configuration, historical omission, unknown availability and observation quality', () => {
  const noObservations = coachingHealthContextSchema.parse({
    sharing_enabled: true,
    providers: [{ provider: 'apple_health', timezone: 'Europe/Berlin', items: [] }],
  });
  const staleContext = coachingHealthContextSchema.parse({
    sharing_enabled: true,
    providers: [
      {
        provider: 'apple_health',
        timezone: 'Europe/Berlin',
        items: [
          {
            ...day,
            measurements: [{ ...measurements[0], stale: true, coverage: 'partial' }],
          },
        ],
      },
    ],
  });
  expect(healthContextState(undefined, false, false, false).status).toBe('not_configured');
  expect(healthContextState(undefined, true, true, false).status).toBe(
    'historical_reference_not_included',
  );
  expect(healthContextState(undefined, true, false, false).status).toBe('unavailable_unspecified');
  expect(healthContextState(undefined, true, false, true).status).toBe('invalid_upstream_data');
  expect(healthContextState(noObservations, true, false, false).status).toBe(
    'sharing_enabled_no_observations',
  );
  expect(healthContextState(staleContext, true, false, false)).toMatchObject({
    status: 'partial_observations',
    has_current_observations: false,
    has_partial_observations: true,
    has_stale_observations: true,
  });
});

it('validates daily-series shape and retains unknown columns', () => {
  const series = {
    schema_version: '1.0',
    columns: [
      { key: 'date' },
      { key: 'sleep_total', unit: 'min', group: 'health' },
      { key: 'future_metric', group: 'future', vendor_field: 'retained' },
    ],
    rows: [
      ['2027-01-01', 451, 'a'],
      ['2027-01-02', null, 'b'],
    ],
  };
  expect(dailySeriesSchema.parse(series)).toEqual(series);
});

it.each([
  {
    columns: [{ key: 'date' }, { key: 'date' }],
    rows: [['2027-01-01', '2027-01-01']],
  },
  { columns: [{ key: 'date' }, { key: 'energy' }], rows: [['2027-01-01']] },
  {
    columns: [{ key: 'date' }],
    rows: [['2027-01-02'], ['2027-01-01']],
  },
  {
    columns: [{ key: 'date' }],
    rows: Array.from({ length: 91 }, (_, index) => [
      new Date(Date.UTC(2027, 0, index + 1)).toISOString().slice(0, 10),
    ]),
  },
])('rejects malformed or oversized daily-series data', ({ columns, rows }) => {
  expect(dailySeriesSchema.safeParse({ schema_version: '1.0', columns, rows }).success).toBe(false);
});
