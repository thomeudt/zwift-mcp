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

const nullableNumber = z.number().finite().nullable();
const count = z.number().int().nonnegative();
const recovery = z.object({
  sleeping_heart_rate_median_bpm: nullableNumber,
  sleeping_heart_rate_p10_bpm: nullableNumber,
  sleeping_heart_rate_sample_count: count,
  sleeping_hrv_sdnn_median_ms: nullableNumber,
  sleeping_hrv_sample_count: count,
  sleeping_respiratory_rate_median: nullableNumber,
  sleeping_respiratory_rate_sample_count: count,
  sleeping_spo2_median_percent: nullableNumber,
  sleeping_spo2_sample_count: count,
  sleeping_wrist_temperature_c: nullableNumber,
  sleeping_wrist_temperature_sample_count: count,
  sleeping_wrist_temperature_deviation_c: nullableNumber.optional(),
});
const sleep = z.object({
  sleep_start_at: z.iso.datetime({ offset: true }).nullable(),
  sleep_end_at: z.iso.datetime({ offset: true }).nullable(),
  total_sleep_minutes: nullableNumber,
  sleep_opportunity_minutes: nullableNumber,
  awake_after_sleep_onset_minutes: nullableNumber,
  awakening_count: count.nullable(),
  core_sleep_minutes: nullableNumber,
  deep_sleep_minutes: nullableNumber,
  rem_sleep_minutes: nullableNumber,
  unspecified_sleep_minutes: nullableNumber,
  conflicting_stage_minutes: z.number().finite().nonnegative(),
  sleep_efficiency_percent: nullableNumber,
  sleep_midpoint: z.iso.datetime({ offset: true }).nullable(),
  sleep_duration_7d_average: nullableNumber.optional(),
  sleep_duration_7d_valid_nights: count.max(7).optional(),
  sleep_deficit_7d_minutes: nullableNumber,
  sleep_goal_minutes: nullableNumber.optional(),
});
const activityMetric = z.object({
  value: nullableNumber,
  observed_value: nullableNumber,
  unit: z.enum(['count', 'kcal', 'm']),
  coverage: z.enum(['complete', 'partial', 'missing']),
  captured_interval_fraction: z.number().finite().min(0).max(1),
  sample_count: count,
  excluded_sample_count: count,
  sources: z.array(source).optional(),
  aggregation_method: z.literal('single_source_non_overlapping_intervals'),
  period_status: z.enum(['completed', 'so_far', 'future']).optional(),
  value_semantics: z.enum(['recorded_amount', 'missing', 'so_far', 'future']).optional(),
  source_category: z.enum(['watch', 'phone', 'other']).nullable().optional(),
  measurement_count: count.optional(),
});
const activity = z.object({
  steps_total: activityMetric.extend({ unit: z.literal('count') }),
  active_energy_kcal: activityMetric.extend({ unit: z.literal('kcal') }),
  basal_energy_kcal: activityMetric.extend({ unit: z.literal('kcal') }),
  walking_running_distance_m: activityMetric.extend({ unit: z.literal('m') }),
  flights_climbed: activityMetric.extend({ unit: z.literal('count') }),
});
const bodyComposition = z.object({
  body_mass_kg: nullableNumber,
  body_fat_percent: nullableNumber,
  resting_heart_rate_bpm: nullableNumber,
  heart_rate_recovery_one_minute_bpm: nullableNumber,
});
const baselineMetric = z.enum([
  'sleeping_hrv_sdnn_median_ms',
  'sleeping_heart_rate_median_bpm',
  'resting_heart_rate_bpm',
  'sleeping_respiratory_rate_median',
  'sleeping_wrist_temperature_c',
  'total_sleep_minutes',
  'sleep_midpoint_minutes',
  'steps_total',
  'active_energy_kcal',
  'body_mass_kg',
]);
const baseline = z.object({
  current_value: nullableNumber,
  baseline_value: nullableNumber,
  deviation_absolute: nullableNumber,
  deviation_percent: nullableNumber,
  median_absolute_deviation: nullableNumber,
  trend: z.enum(['rising', 'falling', 'stable', 'insufficient_data']),
  baseline_window_days: z.union([z.literal(7), z.literal(14), z.literal(28)]),
  valid_days: count,
  sample_count: count,
  coverage: z.number().finite().min(0).max(1),
  confidence: z.enum(['building', 'limited', 'supported']),
  latest_measurement_at: z.iso.datetime({ offset: true }).nullable(),
});
const usualValue = z.object({
  usual_low: nullableNumber,
  usual_high: nullableNumber,
  usual_status: z.enum(['within', 'below', 'above', 'building', 'missing']),
  valid_days: count,
});
const usual = z.partialRecord(baselineMetric, usualValue);
const qualityMetric = z.enum([
  ...baselineMetric.options,
  'sleeping_heart_rate_p10_bpm',
  'sleeping_spo2_median_percent',
  'body_fat_percent',
  'heart_rate_recovery_one_minute_bpm',
  'active_energy_kcal',
  'basal_energy_kcal',
  'walking_running_distance_m',
  'flights_climbed',
]);
const dataQuality = z.object({
  sample_counts: z.partialRecord(qualityMetric, count),
  sources: z.partialRecord(qualityMetric, z.array(source)).optional(),
  latest_by_metric: z
    .partialRecord(qualityMetric, z.iso.datetime({ offset: true }).nullable())
    .optional(),
  latest_measurement_at: z.iso.datetime({ offset: true }).nullable(),
  sleep_stage_conflict: z.boolean(),
  night_has_sleep_intervals: z.boolean(),
  stale: z.boolean().optional(),
  sample_confidence: z
    .partialRecord(qualityMetric, z.enum(['missing', 'limited', 'recorded']))
    .optional(),
});
const trend = z.object({
  date: z.iso.date(),
  recovery,
  total_sleep_minutes: nullableNumber,
  resting_heart_rate_bpm: nullableNumber.optional(),
  body_mass_kg: nullableNumber,
  steps_total: nullableNumber,
  activity: activity.partial().optional(),
  usual: usual.optional(),
  watch_worn_day: z.enum(['yes', 'partial', 'no']).nullable().optional(),
});

const providerHealthSummary = z.object({
  provider: z.string().min(1).max(100),
  timezone,
  items: z.array(dailyHealthSummary).max(90).optional(),
  recovery: recovery.optional(),
  sleep: sleep.optional(),
  activity: activity.partial().optional(),
  body_composition: bodyComposition.optional(),
  baselines: z.partialRecord(baselineMetric, z.array(baseline).max(3)).optional(),
  usual: usual.optional(),
  trends: z.array(trend).max(28).optional(),
  data_quality: dataQuality.optional(),
});

export const coachingHealthContextSchema = z.object({
  sharing_enabled: z.literal(true),
  providers: z.array(providerHealthSummary),
});

const dailySeriesColumn = z.looseObject({
  key: z.string().min(1),
  group: z.string().optional(),
  unit: z.string().optional(),
});

export const dailySeriesSchema = z
  .looseObject({
    schema_version: z.literal('1.0'),
    columns: z.array(dailySeriesColumn).min(1),
    rows: z.array(z.array(z.unknown())).max(90),
  })
  .superRefine((series, context) => {
    const keys = series.columns.map((column) => column.key);
    if (new Set(keys).size !== keys.length) {
      context.addIssue({
        code: 'custom',
        message: 'Column keys must be unique.',
        path: ['columns'],
      });
    }
    const dateColumn = keys.indexOf('date');
    if (dateColumn === -1) {
      context.addIssue({
        code: 'custom',
        message: 'A date column is required.',
        path: ['columns'],
      });
      return;
    }
    let previousDate: string | null = null;
    series.rows.forEach((row, index) => {
      if (row.length !== keys.length) {
        context.addIssue({
          code: 'custom',
          message: 'Row length must match the column count.',
          path: ['rows', index],
        });
        return;
      }
      const currentDate = z.iso.date().safeParse(row[dateColumn]);
      if (!currentDate.success) {
        context.addIssue({
          code: 'custom',
          message: 'Each row must contain a valid date.',
          path: ['rows', index, dateColumn],
        });
        return;
      }
      if (previousDate !== null && currentDate.data <= previousDate) {
        context.addIssue({
          code: 'custom',
          message: 'Rows must be ordered by ascending date.',
          path: ['rows', index, dateColumn],
        });
      }
      previousDate = currentDate.data;
    });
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
  const measurements = health?.providers.flatMap(
    (provider) => provider.items?.flatMap((item) => item.measurements) ?? [],
  );
  const extended = health?.providers.filter(
    (provider) =>
      Object.values(provider.body_composition ?? {}).some((value) => value !== null) ||
      typeof provider.sleep?.total_sleep_minutes === 'number' ||
      Object.values(provider.activity ?? {}).some(
        (item) => item?.observed_value !== null && item?.observed_value !== undefined,
      ),
  );
  const has_current_observations =
    (measurements?.some((measurement) => !measurement.stale) ?? false) ||
    (extended?.some((provider) => provider.data_quality?.stale === false) ?? false);
  const has_partial_observations =
    (measurements?.some((measurement) => measurement.coverage === 'partial') ?? false) ||
    (extended?.some((provider) =>
      Object.values(provider.activity ?? {}).some((item) => item?.coverage === 'partial'),
    ) ??
      false);
  const has_stale_observations =
    (measurements?.some((measurement) => measurement.stale) ?? false) ||
    (extended?.some((provider) => provider.data_quality?.stale === true) ?? false);

  const status: HealthContextState = !configured
    ? 'not_configured'
    : historical
      ? 'historical_reference_not_included'
      : invalid
        ? 'invalid_upstream_data'
        : !health
          ? 'unavailable_unspecified'
          : !measurements?.length && !extended?.length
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
