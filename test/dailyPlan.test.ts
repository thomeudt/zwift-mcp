import { readFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { z } from 'zod';
import { dailyPlan, compareDay, planTargetOperations } from '../src/engine/dailyPlan.js';
import { planV2 } from '../src/engine/sessionV2.js';
import { planTempoDescription } from '../src/engine/tempo.js';

const plan = dailyPlan.parse(JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8')));
const { date } = plan;
it('describes plan tempos in v1, target updates and v2 without rejecting legacy values', () => {
  for (const schema of [dailyPlan, planTargetOperations, planV2]) {
    expect(JSON.stringify(z.toJSONSchema(schema))).toContain(
      planTempoDescription.replaceAll('"', '\\"'),
    );
  }
  const legacy = structuredClone(plan);
  legacy.gym.targets[0]!.tempo = 'kontrolliert';
  expect(dailyPlan.parse(legacy).gym.targets[0]!.tempo).toBe('kontrolliert');
  expect(
    planTargetOperations.parse([{ op: 'update', index: 0, changes: { tempo: 'langsam' } }]),
  ).toMatchObject([{ changes: { tempo: 'langsam' } }]);
  const v2 = {
    version: 'DAY_PLAN v2',
    date,
    status: 'planned',
    sessions: [
      {
        session_id: 's',
        sport: 'strength',
        exercises: [
          {
            recorded_name: 'Row',
            sets: [{ type: 'working', count: 1, tempo: 'kontrolliert' }],
          },
        ],
      },
    ],
  };
  expect(planV2.parse(v2).sessions[0]!.exercises[0]!.sets[0]!.tempo).toBe('kontrolliert');
});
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
