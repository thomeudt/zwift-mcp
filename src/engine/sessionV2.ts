import { z } from 'zod';
import { planTempoDescription } from './tempo.js';

const id = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9._:-]+$/);
export const sessionIdV2 = id;
const text = z.string().max(4000).nullable();
const number = z.number().nonnegative().nullable();
const object = z.record(z.string(), z.unknown()).nullable();
// MetricCore permits unchanged historical values even when they no longer satisfy validation.
const historicalNutritionValue = z
  .unknown()
  .describe('Existing historical value; preserve unchanged.');
const nutritionText = z.union([z.string(), z.null(), historicalNutritionValue]);
const nutritionTotal = z.union([
  z.number().nonnegative(),
  z.literal(''),
  z.null(),
  historicalNutritionValue,
]);
const nutrition = z
  .looseObject({
    breakfast_desc: nutritionText.optional().describe('Breakfast description with quantities.'),
    lunch_desc: nutritionText.optional().describe('Lunch description with quantities.'),
    dinner_desc: nutritionText.optional().describe('Dinner description with quantities.'),
    snacks_desc: nutritionText.optional().describe('Snack descriptions with quantities.'),
    totals_P_g: nutritionTotal
      .optional()
      .describe('Estimated total protein for the whole day in grams.'),
    totals_C_g: nutritionTotal
      .optional()
      .describe('Estimated total carbohydrates for the whole day in grams.'),
    totals_F_g: nutritionTotal
      .optional()
      .describe('Estimated total fat for the whole day in grams.'),
    totals_kcal: nutritionTotal
      .optional()
      .describe('Estimated total energy for the whole day in kcal.'),
  })
  .nullable();
const load = z
  .strictObject({
    value: number.optional(),
    unit: text.optional(),
    convention: text.optional(),
    label: text.optional(),
  })
  .nullable();
const refs = {
  exercise_id: id.nullable().optional(),
  variant_id: id.nullable().optional(),
  personal_exercise_id: id.nullable().optional(),
};
const setType = z.enum(['warm-up', 'working', 'top', 'backoff', 'drop', 'rest-pause']).nullable();
const prescription = z.strictObject({
  type: setType,
  count: z.int().min(1).max(1000),
  reps: z.strictObject({ min: number, max: number }).nullable().optional(),
  load: load.optional(),
  rir: number.optional(),
  tempo: text.optional().describe(planTempoDescription),
  rest_seconds: number.optional(),
  notes: text.optional(),
  legacy_text: text.optional(),
});
export const workoutLinkV2 = z.union([
  z.strictObject({ workout_id: id }),
  z.strictObject({
    workout_id: id,
    uid: id,
    provider: z.literal('intervals'),
    event_id: z.int().positive(),
  }),
]);
export const affectedLinkV2 = z.strictObject({
  session_id: id,
  from: z.iso.date(),
  to: z.iso.date(),
  workout_link: workoutLinkV2.nullable(),
  scheduled_event: z
    .strictObject({
      date: z.iso.date(),
      workout_id: id,
      event_id: z.int().positive(),
    })
    .nullable(),
  linked_actuals: z.array(z.strictObject({ date: z.iso.date(), session_id: id })),
});
const plannedSession = z.strictObject({
  session_id: id,
  sport: z.string().min(1).max(100),
  priority: text.optional(),
  start_time: text.optional(),
  duration_min: number.optional(),
  objective: text.optional(),
  intensity: text.optional(),
  rationale: text.optional(),
  constraints: z.array(text).max(100).optional(),
  exercises: z
    .array(
      z.strictObject({
        ...refs,
        recorded_name: z.string().min(1).max(500).nullable(),
        sets: z.array(prescription).max(200),
      }),
    )
    .max(200),
  workout_link: workoutLinkV2.nullable().optional(),
});
export const actualSessionV2 = z.strictObject({
  session_id: id,
  sport: z.string().min(1).max(100),
  planned_session_id: id.nullable().optional(),
  provider_activity: z
    .strictObject({ provider: id, account_id: id, external_id: id })
    .nullable()
    .optional(),
  provenance: text.optional(),
  started_at: text.optional(),
  duration_min: number.optional(),
  notes: text.optional(),
  measured: z
    .looseObject({ RPE: z.number().min(0).max(10).nullable().optional() })
    .nullable()
    .optional(),
  sets: z
    .array(
      z
        .strictObject({
          set_id: id,
          ...refs,
          recorded_name: z.string().min(1).max(500).nullable(),
          type: setType.optional(),
          reps: number.optional(),
          load: load.optional(),
          rir: number.optional(),
          rir_at_least: z
            .boolean()
            .optional()
            .describe('True means RIR is a lower bound, e.g. 4 means 4+, not an exact 4.'),
          tempo: text.optional(),
          notes: text.optional(),
        })
        .refine((set) => set.rir_at_least === undefined || typeof set.rir === 'number', {
          path: ['rir_at_least'],
          message: 'rir_at_least requires a numeric rir.',
        }),
    )
    .max(2000),
});
export const planV2 = z.strictObject({
  version: z.literal('DAY_PLAN v2'),
  date: z.iso.date(),
  status: z.enum(['planned', 'updated']),
  strategy_ref: z
    .strictObject({
      plan_id: id,
      revision: z.int().positive(),
      phase_id: id.nullable().optional(),
    })
    .nullable()
    .optional(),
  sessions: z.array(plannedSession).max(50),
  nutrition: object.optional(),
  supplements: object.optional(),
  notes: text.optional(),
});
export const actualsV2 = z.strictObject({
  version: z.literal('DAILY_ACTUALS v2'),
  date: z.iso.date(),
  sessions: z.array(actualSessionV2).max(50),
  observations: object.optional(),
  nutrition: nutrition.optional(),
  supplements: object.optional(),
  notes: text.optional(),
});
export type PlanV2 = z.infer<typeof planV2>;
export type ActualsV2 = z.infer<typeof actualsV2>;
