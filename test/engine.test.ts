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
  expect(metrics(w)).toEqual({ duration_sec: 6, IF: null, TSS: null });
  expect(zwo(w)).toContain('CadenceResting="60"><textevent timeoffset="0" message="&quot;&lt;"');
  expect(zwo(w)).toContain('A&amp;B');
});
it('uses full 30-second rolling averages across step boundaries', () => {
  const w = workout.parse({
    name: 'Transition',
    steps: [
      { type: 'steady', sec: 30, power: 0.5 },
      { type: 'intervals', repeat: 1, on: { sec: 15, power: 1 }, off: { sec: 15, power: 0.5 } },
    ],
  });
  const expected =
    (Array.from({ length: 31 }, (_, i) => (15 + Math.min(i, 15) * 0.5) / 30).reduce(
      (sum, p) => sum + p ** 4,
      0,
    ) /
      31) **
    0.25;
  expect(metrics(w).IF).toBeCloseTo(expected, 12);
  expect(metrics(w).TSS).toBeCloseTo((60 / 3600) * expected ** 2 * 100, 12);
});
it('samples ramps at both endpoints and handles the 30-second boundary', () => {
  const ramp = workout.parse({
    name: 'Ramp',
    steps: [{ type: 'ramp', sec: 30, from: 0.5, to: 1 }],
  });
  expect(metrics(ramp).IF).toBeCloseTo(0.75, 12);
  const singleSecondRamp = workout.parse({
    name: 'Short ramp',
    steps: [
      { type: 'ramp', sec: 1, from: 0.6, to: 1 },
      { type: 'steady', sec: 29, power: 0.5 },
    ],
  });
  expect(metrics(singleSecondRamp).IF).toBeCloseTo((0.6 + 29 * 0.5) / 30, 12);
  expect(metrics(workout.parse({ name: 'Short', steps: [{ ...steady, sec: 29 }] }))).toEqual({
    duration_sec: 29,
    IF: null,
    TSS: null,
  });
});
it('does not pretend free riding has known power', () => {
  for (const steps of [
    [{ type: 'free', sec: 60 }],
    [
      { ...steady, sec: 60 },
      { type: 'free', sec: 30 },
      { ...steady, sec: 30 },
    ],
  ]) {
    const w = workout.parse({ name: 'Free', steps });
    expect(metrics(w)).toEqual({
      duration_sec: steps.reduce((sum, step) => sum + step.sec, 0),
      IF: null,
      TSS: null,
    });
  }
});
it('uses the rounded exported targets when converting back to working FTP', () => {
  const w = workout.parse({ name: 'Rounding', steps: [{ ...steady, power: 0.701 }] });
  const scaled = scale(w, 0.9);
  expect(scaled.steps[0]).toMatchObject({ power: 0.631 });
  expect(metrics(scaled, 0.9).IF).toBeCloseTo(0.631 / 0.9, 12);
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
