import { PublicError } from '../config.js';
import type { MetricCore } from '../adapters/metriccore.js';
import type { DailyPlan, PlanTargetOperation } from './dailyPlan.js';

type Training = { date: string; data: Record<string, unknown> };
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const normalized = (value: string) => value.trim().toLocaleLowerCase();
const safeText = (value: unknown) =>
  typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, 200) : '';

export function comparableTraining(plan: DailyPlan, rows: Training[]) {
  const wanted = new Set(
    plan.gym.targets.map((target) => normalized(target.exercise)).filter(Boolean),
  );
  const candidates = rows.flatMap((row) => {
    const gym = row.data.gym;
    if (row.date >= plan.date || !record(gym) || gym.done !== true || !Array.isArray(gym.sets))
      return [];
    const sets = gym.sets.filter(record).filter((set) => typeof set.exercise === 'string');
    const overlap = new Set(
      sets
        .map((set) => normalized(String(set.exercise)))
        .filter((exercise) => wanted.has(exercise)),
    ).size;
    const name = typeof gym.session_type === 'string' ? gym.session_type : '';
    const same =
      !!name && !!plan.gym.session_type && normalized(name) === normalized(plan.gym.session_type);
    if (!same && !overlap) return [];
    return [
      {
        date: row.date,
        session_type: name.slice(0, 200),
        sets: sets.slice(0, 100).map((set) => ({
          exercise: safeText(set.exercise),
          reps: safeText(set.reps),
          load: safeText(set.load),
          RIR: safeText(set.RIR),
        })),
        same,
        overlap,
      },
    ];
  });
  candidates.sort(
    (a, b) =>
      Number(b.same) - Number(a.same) ||
      (a.same ? 0 : b.overlap - a.overlap) ||
      b.date.localeCompare(a.date),
  );
  const chosen = candidates[0];
  if (!chosen) return null;
  return { date: chosen.date, session_type: chosen.session_type, sets: chosen.sets };
}

export async function proposePlan(
  metric: MetricCore,
  plan: DailyPlan,
  revision: number,
  reason: string,
  targetOperations?: PlanTargetOperation[],
) {
  const current = await metric.getPlan(plan.date);
  if (current.revision !== revision)
    throw new PublicError(
      'Daily plan changed. Read the current plan again, show the differences, and reapply the proposal.',
    );
  const start = new Date(`${plan.date}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - 180);
  const rows = await metric.actualsInRange(start.toISOString().slice(0, 10), plan.date);
  const has_actuals = rows.some((row) => row.date === plan.date);
  return {
    proposal: plan,
    current: { plan: current.plan, revision: current.revision },
    comparable: comparableTraining(plan, rows),
    reason,
    has_actuals,
    ...(targetOperations ? { targetOperations } : {}),
  };
}

export function proposalText(result: Awaited<ReturnType<typeof proposePlan>>) {
  const { proposal, current, comparable, reason, has_actuals, targetOperations } = result;
  const gym = proposal.gym.planned
    ? proposal.gym.targets
        .map((target) => `- ${target.exercise}: ${target.sets}, ${target.load}, RIR ${target.RIR}`)
        .join('\n') || '- Keine Übungen'
    : '- Kein Gym geplant';
  const ride = proposal.ride.planned
    ? `${proposal.ride.type}, ${proposal.ride.targets.duration_min || 'kein Ziel'} min, ${proposal.ride.targets.NP_W || 'kein Ziel'} W, RPE ${proposal.ride.targets.RPE || 'kein Ziel'}`
    : 'Keine Fahrt geplant';
  const changed = current.plan
    ? JSON.stringify(current.plan) === JSON.stringify(proposal)
      ? 'Keine Änderungen gegenüber dem gespeicherten Plan.'
      : `Gespeicherter Plan (Revision ${current.revision}): ${JSON.stringify(current.plan)}`
    : 'Noch kein gespeicherter Plan (Revision 0).';
  return [
    `Vorschlag für ${proposal.date} – ${proposal.gym.session_type || proposal.ride.type}`,
    `Begründung: ${reason}`,
    'Gym:',
    gym,
    `Rad: ${ride}`,
    changed,
    targetOperations
      ? `Übungsoperationen: ${JSON.stringify(targetOperations)}. Entfernen löscht auch Zusatzdaten der Übung.`
      : '',
    comparable
      ? `Letztes vergleichbares Training: ${comparable.date} ${comparable.session_type}: ${JSON.stringify(comparable.sets)}`
      : 'Kein vergleichbares Training gefunden.',
    has_actuals ? 'Hinweis: Für diesen Tag sind bereits Ist-Daten vorhanden.' : '',
    'Nichts gespeichert. Zustimmung einholen und anschließend save_daily_plan mit dieser Revision aufrufen.',
  ]
    .filter(Boolean)
    .join('\n');
}
