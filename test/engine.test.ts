import { it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { workout, metrics, scale } from '../src/engine/workout.js';
import { zwo } from '../src/engine/zwo.js';
const steady = { type: 'steady', sec: 3600, power: 0.7 };
const sample = workout.parse({ name: 'Ride', steps: [steady] });
it('enforces bounds and rejects heart rate', () => {
  for (const patch of [
    { sec: 0 },
    { sec: 21601 },
    { power: 0.29 },
    { power: 2.1 },
    { cadence: 49 },
    { cadence: 131 },
    { hr: 130 },
  ])
    expect(workout.safeParse({ name: 'x', steps: [{ ...steady, ...patch }] }).success).toBe(false);
  expect(() => scale(sample, 3)).toThrow();
  expect(() => workout.parse({ name: 'x', steps: Array(7).fill(steady) })).toThrow();
});
it('validates XML strings including supplementary characters on the server', () => {
  expect(workout.safeParse({ ...sample, name: 'Ride 🚲' }).success).toBe(true);
  for (const name of ['bad\u0001', 'bad\ud800'])
    expect(workout.safeParse({ ...sample, name }).success).toBe(false);
});
it('matches constant power and scales 182 watts', () => {
  const m = metrics(sample);
  expect(m.IF).toBeCloseTo(0.7);
  expect(m.TSS).toBeCloseTo(49);
  expect(scale(sample, 260 / 250).steps[0]).toMatchObject({ power: 0.728 });
});
it('escapes XML and samples intervals and ramps', () => {
  const w = workout.parse({
    name: 'A&B',
    steps: [
      { type: 'ramp', sec: 2, from: 0.5, to: 1 },
      {
        type: 'intervals',
        repeat: 2,
        on: { sec: 1, power: 1 },
        off: { sec: 1, power: 0.5, cadence: 60 },
        text: '"<',
      },
    ],
  });
  expect(metrics(w).IF).toBeCloseTo(((1 + 0.5 ** 4) / 2) ** 0.25);
  expect(zwo(w)).toContain('CadenceResting="60"><textevent timeoffset="0" message="&quot;&lt;"');
  expect(zwo(w)).toContain('A&amp;B');
});
it('matches the 60 minute golden file', () => {
  const w = workout.parse({
    name: 'Z2',
    steps: [
      { type: 'warmup', sec: 600, from: 0.5, to: 0.65 },
      ...[
        [600, 0.65, 90],
        [120, 0.67, 70],
        [180, 0.65, 90],
        [480, 0.68, 90],
        [60, 0.62, 105],
        [120, 0.7, 70],
        [240, 0.68, 90],
        [480, 0.7, 90],
        [60, 0.62, 105],
        [120, 0.72, 70],
        [240, 0.68, 90],
      ].map(([sec, power, cadence]) => ({ type: 'steady', sec, power, cadence })),
      { type: 'cooldown', sec: 300, from: 0.6, to: 0.45 },
    ],
  });
  expect(metrics(w).duration_sec).toBe(3600);
  expect(zwo(w)).toBe(readFileSync('test/fixtures/z2.zwo', 'utf8').trim());
});
