import { z } from 'zod';
import type { Context } from '../mcp/context.js';
import { PublicError } from '../config.js';

type Mode = 'initial' | 'change';
type ObjectValue = Record<string, unknown>;
const object = (value: unknown): value is ObjectValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const masterplan = z.object({
  plan_id: z.string().min(1),
  label: z.string(),
  version: z.int().positive(),
  created_at: z.string(),
  markdown: z.string(),
});
const range = (today: string) => {
  const start = new Date(`${today}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - 27);
  return { from: start.toISOString().slice(0, 10), to: today };
};
function sections(markdown: string) {
  const blocks: ObjectValue = {};
  const expression = /^```json metriccore:([a-z0-9_.]+)\r?\n([\s\S]*?)^```\s*$/gm;
  for (const match of markdown.matchAll(expression)) {
    if (!match[1] || !match[2] || Object.hasOwn(blocks, match[1]))
      throw new PublicError('Invalid masterplan sections.');
    try {
      blocks[match[1]] = JSON.parse(match[2]) as unknown;
    } catch {
      throw new PublicError('Invalid masterplan section JSON.');
    }
  }
  if (
    !object(blocks.training) ||
    !Array.isArray(blocks.training.macrocycle) ||
    !object(blocks.goals)
  )
    throw new PublicError('Masterplan training or goals section missing.');
  return blocks;
}
const present = (value: unknown): boolean =>
  object(value)
    ? Object.values(value).some(present)
    : Array.isArray(value)
      ? value.some(present)
      : typeof value === 'string'
        ? value.trim().length > 0
        : value !== null && value !== undefined;

const initialQuestions = [
  ['goals', 'Was ist dein wichtigstes Ziel und wie sollen Rad und Gym gewichtet werden?'],
  ['events', 'Welche Wettkämpfe oder anderen festen Termine gibt es?'],
  ['history', 'Wie hast du bisher trainiert? Stimmen die vorhandenen Trainingsdaten?'],
  [
    'availability',
    'Welche Tage und wie viel Zeit pro Einheit hast du unter Berücksichtigung fester Verpflichtungen?',
  ],
  ['equipment', 'Welche Ausrüstung steht zur Verfügung: Gym, Rolle und Leistungsmesser?'],
  [
    'limitations',
    'Gibt es aktuelle Einschränkungen oder Beschwerden, die wir berücksichtigen sollen?',
  ],
  ['preferences', 'Was trainierst du gern und was soll nicht in den Plan?'],
  ['start', 'Wann möchtest du beginnen?'],
] as const;
const changeQuestions = [
  [
    'reason',
    'Was ist der Anlass der Änderung? Zum Beispiel Zeit, Reise, Krankheit, Beschwerden, Ziel oder Belastung.',
  ],
  ['period', 'Für welchen Zeitraum soll die Änderung gelten?'],
  ['priorities', 'Was soll unbedingt bleiben?'],
] as const;

export async function startPlanningInterview(
  { metric, api, today }: Pick<Context, 'metric' | 'api' | 'today'>,
  input: { mode?: Mode; request?: string },
) {
  const period = range(today);
  const results = await Promise.allSettled([
    metric.masterplan(),
    metric.plannerFtp(),
    api.profile(),
    api.activities(period),
    metric.actualsInRange(period.from, period.to),
  ] as const);
  const sources: { source: string; message: string }[] = [];
  function get<T>(result: PromiseSettledResult<T>, source: string): T | undefined {
    if (result.status === 'fulfilled') return result.value;
    sources.push({
      source,
      message:
        result.reason instanceof PublicError
          ? result.reason.message
          : 'Quelle nicht verfügbar oder ungültig.',
    });
    return undefined;
  }
  const rawPlan = get(results[0], 'MetricCore Masterplan');
  const ftp = get(results[1], 'MetricCore Planner FTP');
  const profile = get(results[2], 'Intervals.icu Profil');
  const rides = get(results[3], 'Intervals.icu Aktivitäten');
  const actuals = get(results[4], 'MetricCore Ist-Daten');
  let plan: z.infer<typeof masterplan> | undefined;
  let blocks: ObjectValue | undefined;
  if (rawPlan) {
    try {
      plan = masterplan.parse(rawPlan);
      blocks = sections(plan.markdown);
    } catch (error) {
      plan = undefined;
      sources.push({
        source: 'MetricCore Masterplan',
        message: error instanceof PublicError ? error.message : 'Ungültige Masterplan-Antwort.',
      });
    }
  }
  const template = object(blocks?.meta) && blocks.meta.template === true;
  const training = object(blocks?.training) ? blocks.training : undefined;
  const phases = training && Array.isArray(training.macrocycle) ? training.macrocycle : [];
  const active = template
    ? undefined
    : phases.find(
        (phase: unknown) =>
          object(phase) &&
          typeof phase.start_date === 'string' &&
          typeof phase.end_date === 'string' &&
          phase.start_date <= today &&
          today <= phase.end_date,
      );
  const phaseTemplateKey = active ? `weekly_template_phase${phases.indexOf(active) + 1}` : '';
  const weeklyTemplate =
    (object(active) && object(active.weekly_template) && active.weekly_template) ||
    (training && object(training[phaseTemplateKey]) && training[phaseTemplateKey]) ||
    (training && object(training.weekly_template_default) && training.weekly_template_default) ||
    (training &&
      active &&
      object(training.weekly_template_phase1) &&
      training.weekly_template_phase1) ||
    (training && object(training.weekly_template) && training.weekly_template) ||
    null;
  const activeOverride = Array.isArray(training?.microcycle_overrides)
    ? training.microcycle_overrides.find(
        (item: unknown) =>
          object(item) &&
          typeof item.start_date === 'string' &&
          typeof item.end_date === 'string' &&
          item.start_date <= today &&
          today <= item.end_date,
      )
    : undefined;
  const goals = !template && object(blocks?.goals) ? blocks.goals : undefined;
  const performance = object(goals?.performance) ? goals.performance : undefined;
  const ownGoals = goals
    ? Object.fromEntries(Object.entries(goals).filter(([key]) => key !== 'milestones'))
    : undefined;
  const competitions = Array.isArray(performance?.competitions)
    ? performance.competitions
    : undefined;
  const milestones = Array.isArray(goals?.milestones) ? goals.milestones : undefined;
  const mode =
    input.mode ?? (blocks ? (template || phases.length === 0 ? 'initial' : 'change') : null);
  const planSource = plan
    ? {
        source: 'MetricCore Masterplan',
        date: plan.created_at,
        plan_id: plan.plan_id,
        version: plan.version,
      }
    : undefined;
  const known = {
    masterplan: planSource ? { ...planSource, label: plan?.label, template } : null,
    current_phase: active && planSource ? { ...planSource, as_of: today, value: active } : null,
    goals: ownGoals && present(ownGoals) && planSource ? { ...planSource, value: ownGoals } : null,
    planning_context:
      planSource && !template
        ? {
            ...planSource,
            constraints: object(blocks?.constraints) ? blocks.constraints : null,
            weekly_template: weeklyTemplate,
            active_override: activeOverride ?? null,
          }
        : null,
    events:
      planSource && (present(competitions) || present(milestones))
        ? { ...planSource, competitions: competitions ?? [], milestones: milestones ?? [] }
        : null,
    ftp:
      ftp || profile
        ? {
            as_of: today,
            planner: ftp ? { source: 'MetricCore Planner FTP', date: today, ...ftp } : null,
            intervals: profile
              ? { source: 'Intervals.icu Profil', date: today, watts: profile.ftp }
              : null,
          }
        : null,
    training: {
      period,
      rides: rides
        ? {
            source: 'Intervals.icu Aktivitäten',
            date: today,
            count: rides.length,
            duration_seconds: rides.every(
              (ride) => typeof (ride.moving_time ?? ride.elapsed_time) === 'number',
            )
              ? rides.reduce((sum, ride) => sum + (ride.moving_time ?? ride.elapsed_time ?? 0), 0)
              : null,
            durations_missing: rides.filter(
              (ride) => typeof (ride.moving_time ?? ride.elapsed_time) !== 'number',
            ).length,
          }
        : null,
      gym: actuals
        ? {
            source: 'MetricCore Ist-Daten',
            date: today,
            recorded_sessions: actuals.filter(
              (row) => object(row.data.gym) && row.data.gym.done === true,
            ).length,
          }
        : null,
    },
  };
  const topics = mode === 'change' ? changeQuestions : initialQuestions;
  const missing: { priority: number; topic: string; question: string }[] = topics.flatMap(
    ([id, question], index) => {
      if (id === 'reason' && input.request?.trim()) return [];
      const adapted =
        id === 'goals' && known.goals
          ? 'Welche Priorität haben die bereits bekannten Ziele und wie sollen Rad und Gym gewichtet werden?'
          : id === 'events' && known.events
            ? 'Gibt es zusätzlich zu den bekannten Terminen weitere feste Verpflichtungen oder Wettkämpfe?'
            : question;
      return [{ priority: index + 1, topic: id, question: adapted }];
    },
  );
  if (plan && !template && phases.length > 0 && !active)
    missing.push({
      priority: 9,
      topic: 'current_phase',
      question: 'Es gibt aktuell keine gültige Phase; Zeitraum und nächste Phase klären.',
    });
  const guide = {
    mode,
    mode_selection: mode
      ? input.mode
        ? 'Vom Nutzer vorgegeben.'
        : 'Aus Vorlage und Phasen abgeleitet.'
      : 'Masterplan nicht verfügbar: Modus beim Nutzer klären, nicht raten.',
    request: input.request ?? null,
    rules: [
      'In der Sprache des Nutzers antworten. Zuerst in zwei bis drei Sätzen Bekanntes zusammenfassen und bestätigen lassen.',
      'Pro Nachricht eine Frage, höchstens zwei eng verwandte; wo sinnvoll kurze Antwortoptionen geben. Bereits Beantwortetes nicht erneut fragen. „Weiß nicht“ und „überspringen“ akzeptieren.',
      'Vorhandene Vorgaben und Wochenvorlagen berücksichtigen; bei teilweise bekannten Themen nur die noch offenen Aspekte erfragen, nicht den bekannten Inhalt erneut.',
      'Höchstens ungefähr acht Fragen bei Erstplanung, vier bei Änderung. Annahmen kennzeichnen und Widersprüche ansprechen.',
      'Vor dem Planen Ziele, Rahmen und Annahmen zusammenfassen; erst nach Bestätigung einen Vorschlag erstellen. Keine Schreibaktion einschließlich Verschieben oder Tauschen ohne ausdrückliche Zustimmung. Bei Abbruch nichts speichern.',
      'Gewicht oder Ernährung nur bei einem vom Nutzer genannten Ziel ansprechen.',
      'Bei Beschwerden keine Diagnose: betroffene Belastung weglassen und ärztliche Abklärung empfehlen. Bei Brustschmerz, Ohnmacht oder Atemnot in Ruhe sofort ärztliche Hilfe empfehlen und nicht weiterplanen. Gesundheitsangaben nur mit Zustimmung im Masterplan speichern.',
      'Masterplanänderungen ohne rohes JSON als bisher, neu und warum zeigen. Erst nach ausdrücklicher Zustimmung mit plan_id und gelesener expected_version speichern; bei Konflikt neu lesen und Unterschiede zeigen, niemals überschreiben. Nicht besprochene Abschnitte erhalten.',
    ],
    questions: topics.map(([topic, question]) => ({ topic, question })),
    initial:
      'Phasen mit Datum, Wochenvorlage, Ziele und Termine im bestehenden Masterplan-Format erstellen. Wettkämpfe nach goals.performance.competitions, Trainingslager als Meilenstein. Nach Zustimmung meta.template auf false setzen, erste Woche besprechen und einzelne Tage mit propose_daily_plan vorschlagen.',
    change:
      'Kleinste passende Änderung nennen: einzelner Tag propose_daily_plan oder nach ausdrücklicher Zustimmung move_daily_plan; einige Tage mehrere Tagespläne und Masterplan unverändert; dauerhafte Änderung oder neues Ziel neue Masterplan-Version. Begrenzte Overrides nur nach Prüfung des vorhandenen Formats verwenden: MetricCore wählt training.microcycle_overrides anhand start_date und end_date und verwendet suggested_week_compiled als Wochenvorlage. Nur verwenden, wenn das Format die Änderung vollständig abbildet. Vergangene Tage und Ist-Daten nie ändern. Gespeicherte Tagespläne im betroffenen Zeitraum mit list_daily_plans lesen, widersprechende Pläne auflisten und nachfragen.',
  };
  return { mode, known, missing, unavailable_sources: sources, guide };
}
