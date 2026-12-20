import { z } from 'zod';

// Keep JS-specific Unicode escapes out of the JSON Schema sent to MCP clients.
const xmlText = /^[\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]*$/u;
const label = z
  .string()
  .max(2048)
  .refine((value) => xmlText.test(value), 'Invalid XML character');
const text = label.optional();
const sec = z.int().min(1).max(21600);
const power = z.number().min(0.3).max(2);
const cadence = z.int().min(50).max(130).optional();
const segment = z.strictObject({ sec, power, cadence });
const ramp = <T extends 'ramp' | 'warmup' | 'cooldown'>(type: T) =>
  z.strictObject({ type: z.literal(type), sec, from: power, to: power, cadence, text });
export const step = z.discriminatedUnion('type', [
  ramp('warmup'),
  ramp('ramp'),
  ramp('cooldown'),
  segment.extend({ type: z.literal('steady'), text }),
  z.strictObject({ type: z.literal('free'), sec, text }),
  z.strictObject({
    type: z.literal('intervals'),
    repeat: z.int().min(1).max(10800),
    on: segment,
    off: segment,
    text,
  }),
]);
type Step = z.infer<typeof step>;
const seconds = (s: Step) => (s.type === 'intervals' ? s.repeat * (s.on.sec + s.off.sec) : s.sec);
export const workout = z
  .strictObject({
    name: label.min(1),
    description: label.optional(),
    steps: z.array(step).min(1).max(21600),
  })
  .refine(
    (w) => w.steps.reduce((sum, s) => sum + seconds(s), 0) <= 21600,
    'Workout exceeds six hours',
  );
export type Workout = z.infer<typeof workout>;

export function scale(w: Workout, factor: number) {
  const adjust = (n: number) => Math.round(n * factor * 1000) / 1000;
  return workout.parse({
    ...w,
    steps: w.steps.map((s) => {
      switch (s.type) {
        case 'intervals':
          return {
            ...s,
            on: { ...s.on, power: adjust(s.on.power) },
            off: { ...s.off, power: adjust(s.off.power) },
          };
        case 'steady':
          return { ...s, power: adjust(s.power) };
        case 'free':
          return s;
        default:
          return { ...s, from: adjust(s.from), to: adjust(s.to) };
      }
    }),
  });
}

export function metrics(w: Workout) {
  let total = 0,
    duration_sec = 0;
  for (const s of w.steps) {
    const n = seconds(s);
    duration_sec += n;
    for (let i = 0; i < n; i++) {
      let p: number;
      switch (s.type) {
        case 'intervals':
          p = i % (s.on.sec + s.off.sec) < s.on.sec ? s.on.power : s.off.power;
          break;
        case 'steady':
          p = s.power;
          break;
        // See docs/ASSUMPTIONS.md for untargeted riding and ramp sampling.
        case 'free':
          p = 0;
          break;
        default:
          p = s.from + ((s.to - s.from) * i) / Math.max(1, n - 1);
      }
      total += p ** 4;
    }
  }
  const IF = (total / duration_sec) ** 0.25;
  return { duration_sec, IF, TSS: (duration_sec / 3600) * IF ** 2 * 100 };
}
