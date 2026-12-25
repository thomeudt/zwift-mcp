import type { Config } from '../config.js';
import type { OIDC } from '../auth/oidc.js';
import { Intervals } from '../adapters/intervals.js';
import { MetricCore } from '../adapters/metriccore.js';
import { Planner } from './planner.js';

export function context(c: Config, oidc: OIDC, sub: string) {
  const metric = new MetricCore(
    c.METRICCORE_BASE_URL,
    () => oidc.getMetricCoreAccessToken(sub),
    c.SESSION_V2_ALLOW_EXPERIMENTAL_WRITES,
  );
  const api = new Intervals(metric);
  const planner = new Planner(sub, api, metric);
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: c.TZ }).format(new Date());
  return { api, metric, planner, today, c, sub };
}
export type Context = ReturnType<typeof context>;
export function week(date: string) {
  const start = new Date(date + 'T00:00:00Z');
  start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  const from = start.toISOString().slice(0, 10);
  start.setUTCDate(start.getUTCDate() + 6);
  return { from, to: start.toISOString().slice(0, 10) };
}
// Serialize read-modify-write cycles per account across stateless requests.
const pending = new Map<string, Promise<void>>();
export async function serialize<T>(sub: string, task: () => Promise<T>) {
  const previous = pending.get(sub);
  let done!: () => void;
  const current = new Promise<void>((resolve) => {
    done = resolve;
  });
  pending.set(sub, current);
  await previous;
  try {
    return await task();
  } finally {
    done();
    if (pending.get(sub) === current) pending.delete(sub);
  }
}
