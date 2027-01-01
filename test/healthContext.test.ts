import { expect, it } from 'vitest';
import { coachingHealthContextSchema, healthContextState } from '../src/engine/healthContext.js';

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

it('preserves supported measurements, sleep windows, providers and quality fields', () => {
  const parsed = coachingHealthContextSchema.parse({
    sharing_enabled: true,
    providers: [
      { provider: 'apple_health', timezone: 'Europe/Berlin', items: [day] },
      { provider: 'future_provider', timezone: 'UTC', items: [] },
    ],
  });
  expect(parsed.providers).toHaveLength(2);
  expect(parsed.providers[0]?.items[0]?.measurements).toHaveLength(6);
  expect(
    parsed.providers[0]?.items[0]?.measurements
      .slice(-2)
      .map((item) => (item.metric === 'sleep_analysis' ? item.window_type : undefined)),
  ).toEqual(['overnight', 'calendar_day']);
  expect(parsed.providers[0]?.items[0]?.measurements[5]).toMatchObject({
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
    expect(restored.providers[0]?.items).toHaveLength(days);
    expect(restored.providers[0]?.items.flatMap((item) => item.measurements)).toHaveLength(
      days * 6,
    );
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
