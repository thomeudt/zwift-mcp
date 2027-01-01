import { z } from 'zod';

const timezone = z
  .string()
  .min(1)
  .max(100)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  });
const source = z.object({
  name: z.string().min(1).max(200),
  bundle_identifier: z.string().min(1).max(255),
  version: z.string().min(1).max(100).optional(),
});
const common = {
  value: z.number().finite().nonnegative(),
  observation_count: z.number().int().positive(),
  sources: z.array(source).min(1),
  coverage: z.enum(['complete', 'partial']),
  latest_measurement_at: z.iso.datetime({ offset: true }),
  missing: z.boolean(),
  stale: z.boolean(),
};

const numericMeasurement = z.discriminatedUnion('metric', [
  z.object({
    ...common,
    metric: z.literal('hrv_sdnn'),
    unit: z.literal('ms'),
    aggregation_method: z.literal('median'),
  }),
  z.object({
    ...common,
    metric: z.literal('resting_heart_rate'),
    unit: z.literal('bpm'),
    aggregation_method: z.literal('latest'),
  }),
  z.object({
    ...common,
    metric: z.literal('respiratory_rate'),
    unit: z.literal('breaths/min'),
    aggregation_method: z.literal('median'),
  }),
  z.object({
    ...common,
    metric: z.literal('body_mass'),
    unit: z.literal('kg'),
    aggregation_method: z.literal('latest'),
  }),
]);

const sleepMeasurement = z
  .object({
    ...common,
    metric: z.literal('sleep_analysis'),
    unit: z.literal('h'),
    aggregation_method: z.literal('union_overlapping_asleep_intervals'),
    window_type: z.enum(['calendar_day', 'overnight']),
    window_start: z.iso.datetime({ offset: true }),
    window_end: z.iso.datetime({ offset: true }),
  })
  .refine((value) => Date.parse(value.window_start) < Date.parse(value.window_end));

export const healthMeasurementSchema = z.union([numericMeasurement, sleepMeasurement]);

const healthMetric = z.enum([
  'hrv_sdnn',
  'resting_heart_rate',
  'respiratory_rate',
  'body_mass',
  'sleep_analysis',
]);

const dailyHealthSummary = z.object({
  date: z.iso.date(),
  timezone,
  measurements: z.array(healthMeasurementSchema).max(6),
  missing: z.array(healthMetric),
  stale: z.array(healthMetric),
});

const providerHealthSummary = z.object({
  provider: z.string().min(1).max(100),
  timezone,
  items: z.array(dailyHealthSummary).max(90),
});

export const coachingHealthContextSchema = z.object({
  sharing_enabled: z.literal(true),
  providers: z.array(providerHealthSummary),
});

export type CoachingHealthContext = z.infer<typeof coachingHealthContextSchema>;

export type HealthContextState =
  | 'not_configured'
  | 'historical_reference_not_included'
  | 'unavailable_unspecified'
  | 'invalid_upstream_data'
  | 'sharing_enabled_no_observations'
  | 'current_observations'
  | 'partial_observations'
  | 'stale_observations';

export function healthContextState(
  health: CoachingHealthContext | undefined,
  configured: boolean,
  historical: boolean,
  invalid: boolean,
): {
  status: HealthContextState;
  has_current_observations: boolean;
  has_partial_observations: boolean;
  has_stale_observations: boolean;
} {
  const measurements = health?.providers.flatMap((provider) =>
    provider.items.flatMap((item) => item.measurements),
  );
  const has_current_observations = measurements?.some((measurement) => !measurement.stale) ?? false;
  const has_partial_observations =
    measurements?.some((measurement) => measurement.coverage === 'partial') ?? false;
  const has_stale_observations = measurements?.some((measurement) => measurement.stale) ?? false;

  const status: HealthContextState = !configured
    ? 'not_configured'
    : historical
      ? 'historical_reference_not_included'
      : invalid
        ? 'invalid_upstream_data'
        : !health
          ? 'unavailable_unspecified'
          : !measurements?.length
            ? 'sharing_enabled_no_observations'
            : has_partial_observations
              ? 'partial_observations'
              : !has_current_observations
                ? 'stale_observations'
                : 'current_observations';

  return {
    status,
    has_current_observations,
    has_partial_observations,
    has_stale_observations,
  };
}
