import { readFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { dailyPlan, compareDay } from '../src/engine/dailyPlan.js';

const plan = dailyPlan.parse(JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8')));
const { date } = plan;
it('compares targets to actual values without converting absent data to zero', () => {
  const data = {
    date,
    gym: { done: true, sets: [{ exercise: ' row ' }, { exercise: 'ROW' }, { exercise: 'Squat' }] },
    ride: { done: true, duration_min: 63, HF_drift_pct: 0 },
    nutrition: { totals_P_g: 141.1, totals_F_g: 0 },
    supps: { caffeine: false },
  };
  expect(compareDay(date, plan, data)).toMatchObject({
    comparison: {
      gym: {
        done: true,
        exercises: [{ target_sets: 3, actual_sets: 2, delta: -1 }],
        unmatched_sets: 1,
      },
      ride: {
        metrics: {
          duration_min: { delta: 3 },
          NP_W: { actual: null, delta: null },
          HR_drift_pct: { actual: 0, delta: -5 },
        },
      },
      nutrition: { protein_g: { delta: -18.9 }, carbs_g: { delta: null }, fat_g: { delta: -80 } },
      supps: { caffeine: { planned: false, actual: false }, creatine_5g: { actual: null } },
    },
  });
});
it('handles missing days, rest days and unstructured set prescriptions', () => {
  expect(compareDay(date, null, { date })).toMatchObject({
    has_plan: false,
    has_actuals: true,
    comparison: null,
  });
  expect(compareDay(date, plan)).toMatchObject({
    has_plan: true,
    has_actuals: false,
    comparison: null,
  });
  const rest = structuredClone(plan);
  rest.ride.planned = false;
  rest.gym.targets[0]!.sets = 'AMRAP';
  expect(compareDay(date, rest, { date })).toMatchObject({
    comparison: {
      gym: { exercises: [{ target_sets: null, actual_sets: null, delta: null }] },
      ride: { metrics: null },
    },
  });
  expect(() => compareDay(date, plan, { date: '2026-01-01' })).toThrow();
});
it('rejects invalid date, version and status while retaining historical fields', () => {
  for (const patch of [{ date: '2026-02-29' }, { version: 'DAILY_ACTUALS v1' }, { status: 'done' }])
    expect(dailyPlan.safeParse({ ...plan, ...patch }).success).toBe(false);
  expect(dailyPlan.parse({ ...plan, historical: { keep: true } }).historical).toEqual({
    keep: true,
  });
});
