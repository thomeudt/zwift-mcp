import { z } from 'zod';

const text = z.string();
const examples = z.array(text).min(1);
export const dailyPlan = z.strictObject({
  version: z.literal('DAY_PLAN v1'),
  date: z.iso.date(),
  status: z.enum(['planned', 'updated']),
  gym: z.strictObject({
    planned: z.boolean(),
    start_time: text,
    session_type: text,
    targets: z.array(
      z.strictObject({ exercise: text, sets: text, load: text, RIR: text, tempo: text }),
    ),
  }),
  ride: z.strictObject({
    planned: z.boolean(),
    window: text,
    type: text,
    targets: z.strictObject({
      duration_min: z.number(),
      NP_W: z.number(),
      cadence_rpm: z.number(),
      HR_drift_max_pct: z.number(),
      RPE: z.number(),
    }),
  }),
  nutrition: z.strictObject({
    pre_gym: z.strictObject({ desc: text, examples }),
    lunch_hint: z.strictObject({ canteen: text, tips: examples }),
    day_targets: z.strictObject({
      protein_g: z.number(),
      carbs_g: z.number(),
      fat_g: z.number(),
      notes: text,
    }),
  }),
  supps: z.strictObject({
    creatine_5g: z.boolean(),
    citrulline_malat: z.boolean(),
    caffeine: z.boolean(),
  }),
  plan_notes: text,
});
export type DailyPlan = z.infer<typeof dailyPlan>;

const fields = z.record(z.string(), z.unknown()).nullish();
const actualDay = z.object({
  date: z.iso.date(),
  gym: fields,
  ride: fields,
  nutrition: fields,
  supps: fields,
});

function difference(target: number, actual: unknown) {
  if (typeof actual !== 'number') return { target, actual: null, delta: null };
  return { target, actual, delta: Number((actual - target).toFixed(3)) };
}

// See docs/ASSUMPTIONS.md for matching rules and units.
export function compareDay(date: string, plan: DailyPlan | null, data?: Record<string, unknown>) {
  const actuals = data ? actualDay.parse(data) : null;
  if ((plan && plan.date !== date) || (actuals && actuals.date !== date))
    throw new Error('Date mismatch');
  const result = { date, plan, actuals, has_plan: !!plan, has_actuals: !!actuals };
  if (!plan || !actuals) return { ...result, comparison: null };
  const { gym, ride, nutrition, supps } = actuals;
  const targets = plan.ride.targets;
  const macros = plan.nutrition.day_targets;
  const sets = z.array(z.object({ exercise: z.unknown() })).safeParse(gym?.sets);
  const normalize = (name: string) => name.trim().toLowerCase();
  const exercises = new Map<string, string[]>();
  for (const target of plan.gym.targets) {
    const key = normalize(target.exercise);
    exercises.set(key, [...(exercises.get(key) ?? []), target.sets]);
  }
  const names = sets.success
    ? sets.data.map((s) => (typeof s.exercise === 'string' ? normalize(s.exercise) : null))
    : null;
  return {
    ...result,
    comparison: {
      gym: {
        planned: plan.gym.planned,
        done: gym?.done ?? null,
        exercises: Array.from(exercises, ([exercise, prescriptions]) => {
          const counts = prescriptions.map((s) => /^\s*(\d+)\s*(?:$|[x×])/i.exec(s)?.[1]);
          const target = counts.every((n) => n !== undefined)
            ? counts.reduce((sum, n) => sum + Number(n), 0)
            : null;
          const actual = names ? names.filter((n) => n === exercise).length : null;
          return {
            exercise,
            prescriptions,
            target_sets: target,
            actual_sets: actual,
            delta: target === null || actual === null ? null : actual - target,
          };
        }),
        unmatched_sets: names ? names.filter((n) => n === null || !exercises.has(n)).length : null,
      },
      ride: {
        planned: plan.ride.planned,
        done: ride?.done ?? null,
        metrics: plan.ride.planned
          ? {
              duration_min: difference(targets.duration_min, ride?.duration_min),
              NP_W: difference(targets.NP_W, ride?.NP_W),
              cadence_rpm: difference(targets.cadence_rpm, ride?.cadence_rpm),
              HR_drift_pct: difference(
                targets.HR_drift_max_pct,
                ride?.HR_drift_pct ?? ride?.HF_drift_pct,
              ),
              RPE: difference(targets.RPE, ride?.RPE),
            }
          : null,
      },
      nutrition: {
        protein_g: difference(macros.protein_g, nutrition?.totals_P_g),
        carbs_g: difference(macros.carbs_g, nutrition?.totals_C_g),
        fat_g: difference(macros.fat_g, nutrition?.totals_F_g),
      },
      supps: Object.fromEntries(
        Object.entries(plan.supps).map(([name, planned]) => [
          name,
          { planned, actual: supps?.[name] ?? null },
        ]),
      ),
    },
  };
}
