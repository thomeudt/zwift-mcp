import { App } from '@modelcontextprotocol/ext-apps';
import type { DailyPlan, PlanTargetOperation } from '../engine/dailyPlan.js';
import { planV2, type PlanV2 } from '../engine/sessionV2.js';

type Training = {
  date: string;
  sets: { exercise: string; reps: string; load: string; RIR: string }[];
};
type Proposal = {
  proposal: DailyPlan;
  current: { plan: DailyPlan | null; revision: number };
  comparable: Training | null;
  reason: string;
  has_actuals: boolean;
  targetOperations?: PlanTargetOperation[];
};
type ProposalV2 = {
  proposal: PlanV2;
  current: { plan: PlanV2 | null; revision: number };
  reason: string;
};
type State = 'checking' | 'open' | 'saving' | 'saved' | 'conflict' | 'uncertain' | 'unavailable';

const app = new App({ name: 'MetricCore Plan-Freigabe', version: '1.0.0' });
const root = document.getElementById('app');
if (!root) throw new Error('Missing app root');
const container: HTMLElement = root;
let data: Proposal;
let plan: DailyPlan;
let dataV2: ProposalV2 | undefined;
let latestPlanV2: PlanV2 | null | undefined;
let latestRevisionV2: number | undefined;
let targetOperations: PlanTargetOperation[] | undefined;
let state: State = 'checking';
let notice = '';
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
type SessionV2 = PlanV2['sessions'][number];
type ExerciseV2 = SessionV2['exercises'][number];
type SetV2 = ExerciseV2['sets'][number];
type JsonRecord = Record<string, unknown>;
const labels: Record<string, string> = {
  breakfast_desc: 'Frühstück',
  constraints: 'Einschränkungen',
  convention: 'Lastkonvention',
  count: 'Sätze',
  dinner_desc: 'Abendessen',
  duration_min: 'Dauer',
  exercise_id: 'Übungs-ID',
  intensity: 'Intensität',
  label: 'Bezeichnung',
  legacy_text: 'Zusätzlicher Text',
  lunch_desc: 'Mittagessen',
  load: 'Last',
  notes: 'Notizen',
  nutrition: 'Ernährung',
  objective: 'Ziel',
  phase_id: 'Phasen-ID',
  personal_exercise_id: 'Persönliche Übungs-ID',
  plan_id: 'Plan-ID',
  priority: 'Priorität',
  recorded_name: 'Übung',
  rationale: 'Begründung',
  rest_seconds: 'Pause',
  revision: 'Revision',
  rir: 'Wiederholungen in Reserve',
  snacks_desc: 'Snacks',
  session_id: 'Einheiten-ID',
  sport: 'Einheit',
  start_time: 'Beginn',
  strategy_ref: 'Trainingsplan',
  supplements: 'Ergänzungen',
  tempo: 'Tempo',
  totals_C_g: 'Kohlenhydrate gesamt (g)',
  totals_F_g: 'Fett gesamt (g)',
  totals_P_g: 'Eiweiß gesamt (g)',
  totals_kcal: 'Energie gesamt (kcal)',
  type: 'Satzart',
  unit: 'Einheit',
  value: 'Wert',
  variant_id: 'Varianten-ID',
  workout_link: 'Workout-Verknüpfung',
};
const germanNumber = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 2 });
const displayLabel = (key: string) =>
  labels[key] ??
  key.replaceAll('_', ' ').replace(/^\p{L}/u, (letter) => letter.toLocaleUpperCase('de-DE'));
const displayValue = (value: unknown): string => {
  if (value === null || value === undefined) return 'Keine Angabe';
  if (typeof value === 'number') return germanNumber.format(value);
  if (typeof value === 'boolean') return value ? 'Ja' : 'Nein';
  if (typeof value === 'string') return value;
  return '';
};
const asRecord = (value: unknown): JsonRecord | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
function appendValue(parent: HTMLElement, key: string, value: unknown) {
  const row = el('div');
  row.className = 'detail-row';
  row.append(el('strong', displayLabel(key)));
  const detail = el('dd');
  const object = asRecord(value);
  if (object) appendFields(detail, object);
  else if (Array.isArray(value)) {
    const list = el('ul');
    for (const item of value) {
      const entry = el('li');
      const nested = asRecord(item);
      if (nested) appendFields(entry, nested);
      else entry.textContent = displayValue(item);
      list.append(entry);
    }
    detail.append(list);
  } else detail.textContent = displayValue(value);
  row.append(detail);
  parent.append(row);
}
function appendFields(parent: HTMLElement, values: JsonRecord, excluded: string[] = []) {
  const fields = Object.entries(values).filter(
    ([key, value]) => !excluded.includes(key) && value !== undefined,
  );
  if (!fields.length) return;
  const list = el('div');
  list.className = 'detail-list';
  for (const [key, value] of fields) appendValue(list, key, value);
  parent.append(list);
}
function appendReadable(parent: HTMLElement, value: unknown) {
  const record = asRecord(value);
  if (record) appendFields(parent, record);
  else if (Array.isArray(value)) {
    const list = el('ul');
    for (const item of value) {
      const entry = el('li');
      appendReadable(entry, item);
      list.append(entry);
    }
    parent.append(list);
  } else parent.append(el('span', displayValue(value)));
}
function appendAdditionalDiff(
  parent: HTMLElement,
  nextValues: JsonRecord,
  oldValues?: JsonRecord,
  excluded: string[] = [],
) {
  const keys = new Set([
    ...Object.keys(nextValues).filter((key) => !excluded.includes(key)),
    ...Object.keys(oldValues ?? {}).filter((key) => !excluded.includes(key)),
  ]);
  const fields = [...keys].filter(
    (key) => nextValues[key] !== undefined || oldValues?.[key] !== undefined,
  );
  if (!fields.length) return;
  const section = el('section');
  section.className = 'additional-fields';
  section.append(el('h4', 'Weitere Angaben'));
  const list = el('div');
  list.className = 'detail-list';
  for (const key of fields) {
    const row = el('div');
    row.className = 'detail-row';
    row.append(el('strong', displayLabel(key)));
    const detail = el('div');
    const oldValue = oldValues?.[key];
    const newValue = nextValues[key];
    if (oldValue !== undefined && newValue !== undefined && same(oldValue, newValue)) {
      appendReadable(detail, newValue);
    } else {
      const comparison = el('div');
      comparison.className = 'detail-diff';
      if (oldValue !== undefined) {
        const old = el('div');
        old.append(el('strong', 'Bisher'));
        const oldContent = el('div');
        oldContent.className = 'old-value';
        appendReadable(oldContent, oldValue);
        old.append(oldContent);
        comparison.append(old);
      }
      if (newValue !== undefined) {
        const next = el('div');
        next.append(el('strong', oldValue === undefined ? 'Neu' : 'Vorschlag'));
        const nextContent = el('div');
        appendReadable(nextContent, newValue);
        next.append(nextContent);
        comparison.append(next);
      }
      comparison.append(
        el(
          'span',
          oldValue === undefined ? 'neu' : newValue === undefined ? 'entfällt' : 'geändert',
        ),
      );
      detail.append(comparison);
    }
    row.append(detail);
    list.append(row);
  }
  section.append(list);
  parent.append(section);
}
const sessionTitle = (session: SessionV2) =>
  session.objective?.trim() ||
  ({ gym: 'Krafttraining', cycling: 'Radtraining', rest: 'Ruhetag' } as Record<string, string>)[
    session.sport.toLowerCase()
  ] ||
  session.sport;
const sportTitle = (sport: string) =>
  (({ gym: 'Kraft', cycling: 'Rad', rest: 'Ruhetag' }) as Record<string, string>)[
    sport.toLowerCase()
  ] || sport;
const dateInWords = (date: string) =>
  new Intl.DateTimeFormat('de-DE', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(new Date(`${date}T12:00:00Z`));
const setTypeLabels: Record<string, string> = {
  'warm-up': 'Aufwärmsatz',
  working: 'Arbeitssatz',
  top: 'Topsatz',
  backoff: 'Back-off-Satz',
  drop: 'Dropsatz',
  'rest-pause': 'Rest-Pause-Satz',
};
const setTypeTitle = (type: unknown) => setTypeLabels[String(type)] ?? displayValue(type);
const formatStartTime = (time: unknown) => {
  if (typeof time !== 'string') return displayValue(time);
  const parsed = new Date(time);
  if (!Number.isNaN(parsed.getTime()) && time.includes('T'))
    return new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' }).format(parsed);
  return time;
};
function formatLoad(load: unknown) {
  const value = asRecord(load);
  if (!value) return load === undefined ? '' : displayValue(load);
  const amount =
    'value' in value
      ? typeof value.value === 'number'
        ? germanNumber.format(value.value)
        : 'Keine Angabe'
      : '';
  const unit =
    'unit' in value ? (typeof value.unit === 'string' ? value.unit : 'Einheit fehlt') : '';
  const label = 'label' in value ? displayValue(value.label) : '';
  const convention = 'convention' in value ? displayValue(value.convention) : '';
  return [
    amount && [amount, unit].filter(Boolean).join(' '),
    label,
    convention,
    !amount && !unit && !label && !convention ? 'Keine Angabe' : '',
  ]
    .filter(Boolean)
    .join(' · ');
}
function repsText(reps: unknown) {
  const range = asRecord(reps);
  if (!range) return '';
  const min = typeof range.min === 'number' ? germanNumber.format(range.min) : '';
  const max = typeof range.max === 'number' ? germanNumber.format(range.max) : '';
  if (!min) return '';
  return min === max || !max ? min : `${min}–${max}`;
}
function prescriptionText(set: SetV2) {
  const parts: string[] = [];
  if (set.type) parts.push(setTypeTitle(set.type));
  const reps = repsText(set.reps);
  parts.push(`${germanNumber.format(set.count)} × ${reps || 'Wiederholungen'}`);
  if (set.load !== undefined) parts.push(formatLoad(set.load));
  if (typeof set.rir === 'number') parts.push(`${germanNumber.format(set.rir)} in Reserve`);
  return parts.join(', ');
}
function appendPrescriptionComparison(parent: HTMLElement, oldSet: SetV2, newSet: SetV2) {
  const fields: Array<{ key: keyof SetV2; value: (set: SetV2) => string | undefined }> = [
    { key: 'type', value: (set) => (set.type ? setTypeTitle(set.type) : undefined) },
    { key: 'count', value: (set) => `${germanNumber.format(set.count)} ×` },
    { key: 'reps', value: (set) => repsText(set.reps) || 'Wiederholungen' },
    { key: 'load', value: (set) => (set.load === undefined ? undefined : formatLoad(set.load)) },
    {
      key: 'rir',
      value: (set) =>
        typeof set.rir === 'number' ? `${germanNumber.format(set.rir)} in Reserve` : undefined,
    },
  ];
  let visible = false;
  for (const field of fields) {
    const oldValue = field.value(oldSet);
    const newValue = field.value(newSet);
    if (oldValue === undefined && newValue === undefined) continue;
    if (visible) parent.append(document.createTextNode(field.key === 'reps' ? ' ' : ', '));
    if (oldValue === newValue) parent.append(document.createTextNode(newValue ?? ''));
    else {
      if (oldValue !== undefined) parent.append(el('del', oldValue), document.createTextNode(' '));
      if (newValue !== undefined) parent.append(el('span', newValue));
      parent.append(
        document.createTextNode(
          ` · ${oldValue === undefined ? 'neu' : newValue === undefined ? 'entfällt' : 'geändert'}`,
        ),
      );
    }
    visible = true;
  }
}
function appendChangedValue(
  parent: HTMLElement,
  label: string,
  oldValue: unknown,
  newValue: unknown,
  formatter: (value: unknown) => string = displayValue,
) {
  const row = el('p');
  row.className = 'comparison-row';
  row.append(el('strong', `${label}: `));
  if (same(oldValue, newValue)) row.append(document.createTextNode(formatter(newValue)));
  else {
    const old = el('del', formatter(oldValue));
    const next = el('span', formatter(newValue));
    row.append(old, document.createTextNode(' '), next, document.createTextNode(' · geändert'));
    row.classList.add('changed');
  }
  parent.append(row);
  return row;
}
function appendPrescriptionMeta(parent: HTMLElement, oldSet: SetV2 | undefined, newSet: SetV2) {
  for (const [key, label] of [
    ['tempo', 'Tempo'],
    ['rest_seconds', 'Pause'],
  ] as const) {
    const oldValue = oldSet?.[key];
    const newValue = newSet[key];
    if (newValue === undefined && oldValue === undefined) continue;
    const value = (item: unknown) =>
      key === 'rest_seconds' && typeof item === 'number'
        ? `${germanNumber.format(item)} Sekunden`
        : displayValue(item);
    if (!oldSet) {
      const row = el('p');
      row.append(el('strong', `${label}: `), document.createTextNode(value(newValue)));
      row.className = 'prescription-meta';
      parent.append(row);
    } else
      appendChangedValue(parent, label, oldValue, newValue, value).classList.add(
        'prescription-meta',
      );
  }
}
function exerciseKey(
  exercise: ExerciseV2,
  field: 'exercise_id' | 'variant_id' | 'personal_exercise_id',
) {
  const value = exercise[field];
  return typeof value === 'string' && value.length ? value : null;
}
function matchExercises(oldExercises: ExerciseV2[], newExercises: ExerciseV2[]) {
  const oldLeft = new Set(oldExercises.keys());
  const newLeft = new Set(newExercises.keys());
  const pairs: Array<{ old: number[]; next: number[]; ambiguous: boolean }> = [];
  const oldAt = (index: number) => oldExercises[index]!;
  const nextAt = (index: number) => newExercises[index]!;
  for (const field of ['exercise_id', 'variant_id', 'personal_exercise_id'] as const) {
    const values = new Set(
      [...oldLeft].map((index) => exerciseKey(oldAt(index), field)).filter(Boolean),
    );
    for (const value of [...newLeft]
      .map((index) => exerciseKey(nextAt(index), field))
      .filter(Boolean))
      values.add(value);
    for (const value of values) {
      const old = [...oldLeft].filter((index) => exerciseKey(oldAt(index), field) === value);
      const next = [...newLeft].filter((index) => exerciseKey(nextAt(index), field) === value);
      if (!old.length || !next.length) continue;
      if (old.length === 1 && next.length === 1) {
        pairs.push({ old, next, ambiguous: false });
        oldLeft.delete(old[0]!);
        newLeft.delete(next[0]!);
      } else {
        pairs.push({ old, next, ambiguous: true });
        old.forEach((index) => oldLeft.delete(index));
        next.forEach((index) => newLeft.delete(index));
      }
    }
  }
  const oldWithoutIdentifierMatches = [...oldLeft];
  const newWithoutIdentifierMatches = [...newLeft];
  const names = new Set([
    ...oldWithoutIdentifierMatches
      .map((index) => oldAt(index).recorded_name)
      .filter((name): name is string => typeof name === 'string'),
    ...newWithoutIdentifierMatches
      .map((index) => nextAt(index).recorded_name)
      .filter((name): name is string => typeof name === 'string'),
  ]);
  for (const name of names) {
    const old = oldWithoutIdentifierMatches.filter((index) => oldAt(index).recorded_name === name);
    const next = newWithoutIdentifierMatches.filter(
      (index) => nextAt(index).recorded_name === name,
    );
    if (!old.length || !next.length) continue;
    if (old.length === 1 && next.length === 1) pairs.push({ old, next, ambiguous: false });
    else pairs.push({ old, next, ambiguous: true });
    old.forEach((index) => oldLeft.delete(index));
    next.forEach((index) => newLeft.delete(index));
  }
  for (const index of oldLeft) pairs.push({ old: [index], next: [], ambiguous: false });
  for (const index of newLeft) pairs.push({ old: [], next: [index], ambiguous: false });
  return pairs.sort(
    (a, b) =>
      (a.next[0] ?? Number.MAX_SAFE_INTEGER) - (b.next[0] ?? Number.MAX_SAFE_INTEGER) ||
      (a.old[0] ?? Number.MAX_SAFE_INTEGER) - (b.old[0] ?? Number.MAX_SAFE_INTEGER),
  );
}
function renderExercise(
  parent: HTMLElement,
  exercise: ExerciseV2,
  oldExercise?: ExerciseV2,
  status?: 'neu' | 'entfällt' | 'geändert' | 'unverändert',
  positionDiff?: { from: number; to: number },
) {
  const card = el('article');
  card.className = 'exercise-card';
  const removed = status === 'entfällt';
  const oldName = oldExercise?.recorded_name ?? '';
  const newName = exercise.recorded_name ?? 'Übung nicht benannt';
  const oldSingleSet = oldExercise?.sets.length === 1 ? oldExercise.sets[0]! : undefined;
  const newSingleSet = exercise.sets.length === 1 ? exercise.sets[0]! : undefined;
  const heading = el('h4');
  if (removed) heading.append(el('del', newName));
  else if (oldExercise && oldName !== newName) {
    heading.append(
      el('del', oldName),
      document.createTextNode(' '),
      el('span', newName),
      document.createTextNode(' · geändert'),
    );
  } else heading.textContent = newName;
  const inlinePrescription = !!newSingleSet && (!!oldSingleSet || !oldExercise);
  if (inlinePrescription && newSingleSet) {
    heading.append(document.createTextNode(' · '));
    if (oldSingleSet) appendPrescriptionComparison(heading, oldSingleSet, newSingleSet);
    else {
      heading.append(document.createTextNode(prescriptionText(newSingleSet)));
      if (status === 'neu') heading.append(document.createTextNode(' · neu'));
    }
  }
  card.append(heading);
  if (status === 'neu' && !exercise.sets.length) card.append(el('p', 'neu'));
  if (removed) {
    for (const set of exercise.sets) {
      const line = el('p');
      line.append(el('del', prescriptionText(set)), document.createTextNode(' · entfällt'));
      card.append(line);
      if (set.tempo || typeof set.rest_seconds === 'number') {
        const meta = el('p');
        meta.className = 'prescription-meta';
        meta.textContent = [
          set.tempo ? `Tempo: ${set.tempo}` : '',
          typeof set.rest_seconds === 'number'
            ? `Pause: ${germanNumber.format(set.rest_seconds)} Sekunden`
            : '',
        ]
          .filter(Boolean)
          .join(' · ');
        card.append(meta);
      }
    }
    appendAdditionalDiff(card, {}, asRecord(exercise) ?? {}, ['recorded_name', 'sets']);
    parent.append(card);
    return;
  }
  if (positionDiff) appendChangedValue(card, 'Reihenfolge', positionDiff.from, positionDiff.to);
  const maxSets = Math.max(oldExercise?.sets.length ?? 0, exercise.sets.length);
  for (let index = 0; index < maxSets; index++) {
    const prior = oldExercise?.sets[index];
    const current = exercise.sets[index];
    if (index === 0 && inlinePrescription) {
      if (current) appendPrescriptionMeta(card, prior, current);
    } else if (prior && current && same(prior, current)) {
      const row = el('p', prescriptionText(current));
      row.className = 'prescription-row';
      card.append(row);
      appendPrescriptionMeta(card, prior, current);
    } else {
      const row = el('p');
      row.className = 'prescription-row';
      if (prior && current) appendPrescriptionComparison(row, prior, current);
      else if (prior)
        row.append(el('del', prescriptionText(prior)), document.createTextNode(' · entfällt'));
      else if (current) row.append(document.createTextNode(`${prescriptionText(current)} · neu`));
      card.append(row);
      if (current) appendPrescriptionMeta(card, prior, current);
      else if (prior) {
        const meta = el(
          'p',
          [
            prior.tempo ? `Tempo: ${prior.tempo}` : '',
            typeof prior.rest_seconds === 'number'
              ? `Pause: ${germanNumber.format(prior.rest_seconds)} Sekunden`
              : '',
          ]
            .filter(Boolean)
            .join(' · '),
        );
        if (meta.textContent) card.append(meta);
      }
    }
    if (index === 0 && newSingleSet) {
      appendAdditionalDiff(card, asRecord(current) ?? {}, asRecord(prior) ?? undefined, [
        'type',
        'count',
        'reps',
        'load',
        'rir',
        'tempo',
        'rest_seconds',
      ]);
    } else if (current || prior)
      appendAdditionalDiff(card, asRecord(current) ?? {}, asRecord(prior) ?? undefined, [
        'type',
        'count',
        'reps',
        'load',
        'rir',
        'tempo',
        'rest_seconds',
      ]);
  }
  if (!exercise.sets.length) card.append(el('p', 'Keine Vorgaben für diese Übung.'));
  appendAdditionalDiff(card, asRecord(exercise) ?? {}, asRecord(oldExercise) ?? undefined, [
    'recorded_name',
    'sets',
  ]);
  parent.append(card);
}
function renderSession(
  parent: HTMLElement,
  session: SessionV2,
  oldSession?: SessionV2,
  status?: 'neu' | 'entfällt' | 'geändert' | 'unverändert',
) {
  const card = el('article');
  card.className = 'session-card';
  if (session.sport.toLowerCase() === 'gym') card.classList.add('gym-session');
  if (session.sport.toLowerCase() === 'cycling') card.classList.add('ride-session');
  const removed = status === 'entfällt';
  const heading = el('h3', `${sportTitle(session.sport)}: ${sessionTitle(session)}`);
  if (removed) {
    heading.textContent = '';
    heading.append(el('del', `${sportTitle(session.sport)}: ${sessionTitle(session)}`));
  } else if (oldSession && sessionTitle(oldSession) !== sessionTitle(session)) {
    heading.textContent = '';
    heading.append(
      el('del', `${sportTitle(oldSession.sport)}: ${sessionTitle(oldSession)}`),
      document.createTextNode(' '),
      el('span', `${sportTitle(session.sport)}: ${sessionTitle(session)}`),
    );
  }
  card.append(heading);
  if (status && status !== 'unverändert') card.append(el('p', status));
  for (const [key, label, formatter] of [
    [
      'sport',
      'Sport',
      (value: unknown) => (typeof value === 'string' ? sportTitle(value) : displayValue(value)),
    ],
    [
      'duration_min',
      'Dauer',
      (value: unknown) =>
        typeof value === 'number' ? `${germanNumber.format(value)} Minuten` : displayValue(value),
    ],
    ['intensity', 'Intensität', displayValue],
    ['start_time', 'Beginn', formatStartTime],
    ['objective', 'Ziel', displayValue],
  ] as const) {
    const oldValue = oldSession?.[key];
    const newValue = session[key];
    if (newValue !== undefined || oldValue !== undefined) {
      if (removed) {
        const row = el('p');
        row.append(
          el('strong', `${label}: `),
          el('del', formatter(newValue)),
          document.createTextNode(' · entfällt'),
        );
        card.append(row);
      } else if (oldSession) appendChangedValue(card, label, oldValue, newValue, formatter);
      else {
        const row = el('p');
        row.append(el('strong', `${label}: `), document.createTextNode(formatter(newValue)));
        card.append(row);
      }
    }
  }
  const oldExercises = oldSession?.exercises ?? [];
  const pairs = matchExercises(oldExercises, session.exercises);
  if (session.exercises.length || oldExercises.length) {
    const exerciseList = el('div');
    exerciseList.className = 'exercise-list';
    if (removed) {
      for (const exercise of session.exercises)
        renderExercise(exerciseList, exercise, undefined, 'entfällt');
    }
    for (const pair of removed ? [] : pairs) {
      if (pair.ambiguous) {
        const ambiguity = el('section');
        ambiguity.className = 'ambiguous-match';
        ambiguity.append(el('h4', 'Nicht eindeutig zugeordnet – bitte beide Seiten vergleichen'));
        const columns = el('div');
        columns.className = 'comparison-columns';
        const oldColumn = el('div');
        oldColumn.append(el('h5', 'Bisher'));
        for (const index of pair.old)
          renderExercise(oldColumn, oldExercises[index]!, undefined, 'entfällt');
        const newColumn = el('div');
        newColumn.append(el('h5', 'Vorschlag'));
        for (const index of pair.next)
          renderExercise(newColumn, session.exercises[index]!, undefined, 'neu');
        columns.append(oldColumn, newColumn);
        ambiguity.append(columns);
        exerciseList.append(ambiguity);
        continue;
      }
      const oldExercise = pair.old.length ? oldExercises[pair.old[0]!] : undefined;
      const exercise = pair.next.length ? session.exercises[pair.next[0]!]! : oldExercise;
      if (!exercise) continue;
      const oldIndex = pair.old[0];
      const nextIndex = pair.next[0];
      const positionDiff =
        oldIndex !== undefined && nextIndex !== undefined
          ? { from: oldIndex + 1, to: nextIndex + 1 }
          : undefined;
      const moved = positionDiff !== undefined && positionDiff.from !== positionDiff.to;
      renderExercise(
        exerciseList,
        exercise,
        oldExercise,
        !oldExercise
          ? 'neu'
          : !pair.next.length
            ? 'entfällt'
            : same(oldExercise, exercise) && !moved
              ? 'unverändert'
              : 'geändert',
        moved ? positionDiff : undefined,
      );
    }
    card.append(exerciseList);
  }
  appendAdditionalDiff(
    card,
    removed ? {} : (asRecord(session) ?? {}),
    asRecord(oldSession) ?? (removed ? (asRecord(session) ?? {}) : undefined),
    ['sport', 'objective', 'duration_min', 'intensity', 'start_time', 'exercises'],
  );
  parent.append(card);
}
function renderPlanV2(
  parent: HTMLElement,
  current: PlanV2 | null,
  proposal: PlanV2,
  currentLabel: string,
) {
  const wrapper = el('section');
  wrapper.className = 'plan-comparison';
  wrapper.append(el('h2', current ? currentLabel : 'Neuer Plan für diesen Tag'));
  wrapper.append(el('h3', 'Vorschlag'));
  const previousSessions = current?.sessions ?? [];
  const proposedSessions = proposal.sessions;
  const usedPrevious = new Set<number>();
  const usedProposal = new Set<number>();
  const pairs: Array<{
    old?: SessionV2;
    next?: SessionV2;
    ambiguous?: { old: SessionV2[]; next: SessionV2[] };
  }> = [];
  const allIds = new Set(
    [...previousSessions, ...proposedSessions].map((session) => session.session_id),
  );
  for (const id of allIds) {
    const old = previousSessions.filter((session) => session.session_id === id);
    const next = proposedSessions.filter((session) => session.session_id === id);
    if (!old.length || !next.length) continue;
    old.forEach((session) => usedPrevious.add(previousSessions.indexOf(session)));
    next.forEach((session) => usedProposal.add(proposedSessions.indexOf(session)));
    if (old.length === 1 && next.length === 1) pairs.push({ old: old[0]!, next: next[0]! });
    else pairs.push({ ambiguous: { old, next } });
  }
  for (let index = 0; index < proposedSessions.length; index++)
    if (!usedProposal.has(index)) pairs.push({ next: proposedSessions[index] });
  for (let index = 0; index < previousSessions.length; index++)
    if (!usedPrevious.has(index)) pairs.push({ old: previousSessions[index] });
  if (!pairs.length && !proposedSessions.length) wrapper.append(el('p', 'Ruhetag.'));
  for (const pair of pairs) {
    if (pair.ambiguous) {
      const ambiguity = el('section');
      ambiguity.className = 'ambiguous-match';
      ambiguity.append(el('h3', 'Einheiten nicht eindeutig zugeordnet'));
      const columns = el('div');
      columns.className = 'comparison-columns';
      const oldColumn = el('div');
      oldColumn.append(el('h4', 'Bisher'));
      for (const session of pair.ambiguous.old)
        renderSession(oldColumn, session, undefined, 'entfällt');
      const newColumn = el('div');
      newColumn.append(el('h4', 'Vorschlag'));
      for (const session of pair.ambiguous.next)
        renderSession(newColumn, session, undefined, 'neu');
      columns.append(oldColumn, newColumn);
      ambiguity.append(columns);
      wrapper.append(ambiguity);
      continue;
    }
    const session = pair.next ?? pair.old;
    if (!session) continue;
    renderSession(
      wrapper,
      session,
      pair.old,
      !pair.old
        ? 'neu'
        : !pair.next
          ? 'entfällt'
          : same(pair.old, pair.next)
            ? 'unverändert'
            : 'geändert',
    );
  }
  const oldPlan = asRecord(current) ?? undefined;
  const newPlan = asRecord(proposal) ?? {};
  appendAdditionalDiff(wrapper, newPlan, oldPlan, [
    'version',
    'date',
    'status',
    'sessions',
    'strategy_ref',
    'nutrition',
    'supplements',
    'notes',
  ]);
  if (current && current.status !== proposal.status)
    appendChangedValue(
      wrapper,
      'Planstatus',
      current.status === 'updated' ? 'Aktualisiert' : 'Geplant',
      proposal.status === 'updated' ? 'Aktualisiert' : 'Geplant',
    );
  for (const key of ['nutrition', 'supplements', 'notes'] as const) {
    const value = proposal[key];
    const oldValue = current?.[key];
    if (value === undefined && oldValue === undefined) continue;
    const block = el('section');
    block.className = 'plan-extra';
    block.append(el('h3', displayLabel(key)));
    appendAdditionalDiff(
      block,
      value === undefined ? {} : { [key]: value },
      oldValue === undefined ? undefined : { [key]: oldValue },
      [],
    );
    wrapper.append(block);
  }
  parent.append(wrapper);
}
const button = (text: string, handler: () => void, disabled = false) => {
  const node = el('button', text);
  node.type = 'button';
  node.disabled = disabled;
  node.addEventListener('click', handler);
  return node;
};
function field(
  label: string,
  value: string | number,
  onChange: (value: string) => void,
  numeric = false,
) {
  const wrapper = el('label');
  wrapper.append(el('span', label));
  const input = el('input');
  input.value = numeric && value === 0 ? '' : String(value);
  if (numeric) {
    input.type = 'number';
    input.inputMode = 'decimal';
    input.min = '0';
    input.step = 'any';
    input.placeholder = 'kein Ziel';
  }
  input.disabled = state !== 'open';
  input.addEventListener('input', () => onChange(input.value));
  wrapper.append(input);
  return wrapper;
}
function render() {
  if (dataV2) {
    renderV2();
    return;
  }
  container.replaceChildren();
  const header = el('header');
  header.append(
    el('h1', `${plan.date} · ${plan.gym.session_type || plan.ride.type || 'Tagesplan'}`),
  );
  const reasonPreview = el('p', data.reason);
  reasonPreview.className = 'reason-preview';
  header.append(reasonPreview);
  const details = el('details');
  details.append(el('summary', 'Begründung anzeigen'), el('p', data.reason));
  header.append(details);
  container.append(header);
  const message = el(
    'p',
    notice ||
      (
        {
          checking: 'Aktuellen Plan prüfen …',
          open: 'Vorschlag – noch nicht gespeichert.',
          saving: 'Plan wird gespeichert …',
          saved: 'Gespeichert',
          conflict: 'Der Plan hat sich geändert. Dieser Vorschlag kann nicht gespeichert werden.',
          uncertain:
            'Der Speicherstatus ist unklar. Nicht erneut speichern; den aktuellen Plan prüfen.',
          unavailable:
            'Dieser Host erlaubt die erforderlichen Tool-Aufrufe nicht. Bitte im Chat ändern.',
        } satisfies Record<State, string>
      )[state],
  );
  message.setAttribute('role', 'status');
  container.append(message);
  if (data.has_actuals)
    container.append(el('p', 'Für diesen Tag sind bereits Ist-Daten vorhanden.'));
  if (data.current.plan && !same(plan, data.current.plan))
    container.append(el('p', 'Geändert gegenüber dem gespeicherten Plan.'));
  if (data.targetOperations?.length) {
    container.append(el('p', `Übungsoperationen: ${JSON.stringify(data.targetOperations)}`));
    if (data.targetOperations.some((operation) => operation.op === 'remove'))
      container.append(
        el('p', 'Entfernte Übungen werden einschließlich ihrer Zusatzdaten gelöscht.'),
      );
  }
  function renderV2() {
    if (!dataV2) return;
    container.replaceChildren();
    const titles = dataV2.proposal.sessions.map(sessionTitle);
    container.append(
      el(
        'h1',
        `${dateInWords(dataV2.proposal.date)}: ${titles.length ? titles.join(' und ') : 'Ruhetag'}`,
      ),
    );
    container.append(el('p', dataV2.reason));
    const message = el(
      'p',
      notice ||
        (
          {
            checking: 'Aktuellen Plan prüfen …',
            open: dataV2.current.plan
              ? 'Vorschlag – noch nicht gespeichert.'
              : 'Neuer Plan für diesen Tag.',
            saving: 'Plan wird gespeichert …',
            saved: 'Gespeichert',
            conflict: 'Der Plan wurde inzwischen geändert.',
            uncertain:
              'Der Speicherstatus ist unklar. Nicht erneut speichern; den aktuellen Plan prüfen.',
            unavailable: 'Planprüfung nicht verfügbar. Bitte im Chat fortfahren.',
          } satisfies Record<State, string>
        )[state],
    );
    message.setAttribute('role', 'status');
    container.append(message);
    container.append(
      el(
        'p',
        dataV2.proposal.status === 'updated' ? 'Planstatus: aktualisiert.' : 'Planstatus: geplant.',
      ),
    );
    const comparisonPlan = latestPlanV2 !== undefined ? latestPlanV2 : dataV2.current.plan;
    renderPlanV2(
      container,
      comparisonPlan,
      dataV2.proposal,
      latestPlanV2 !== undefined
        ? 'Aktueller Stand im Vergleich zum Vorschlag'
        : 'Gespeicherter Plan im Vergleich zum Vorschlag',
    );
    container.append(
      el(
        'p',
        'Gespeichert wird nur dieser Tagesplan. Erfasste Trainings und Workouts in Intervals.icu oder Zwift bleiben, wie sie sind.',
      ),
    );
    const technical = el('details');
    technical.append(el('summary', 'Technische Details'));
    const revision = el('p', `Bisherige Revision: ${dataV2.current.revision}`);
    if (latestRevisionV2 !== undefined)
      revision.append(document.createTextNode(` · aktueller Stand: ${latestRevisionV2}`));
    technical.append(
      revision,
      el('h3', 'Gespeicherter Plan'),
      el('pre', JSON.stringify(comparisonPlan, null, 2)),
      el('h3', 'Vorschlag'),
      el('pre', JSON.stringify(dataV2.proposal, null, 2)),
    );
    container.append(technical);
    const actions = el('footer');
    actions.append(button('Speichern', () => void save(), state !== 'open'));
    actions.append(button('Im Chat ändern', () => void changeInChat(), state === 'saving'));
    if (state === 'conflict' || state === 'uncertain')
      actions.append(button('Neuen Stand ansehen', () => void checkCurrent()));
    container.append(actions);
  }
  const gym = el('section');
  const gymHeading = el('h2', '□ Gym');
  gymHeading.className = 'gym';
  gym.append(gymHeading);
  if (!plan.gym.planned) gym.append(el('p', 'Nicht geplant'));
  for (const [index, target] of plan.gym.targets.entries()) {
    const box = el('article');
    box.append(el('h3', target.exercise));
    const old = data.current.plan?.gym.targets[index];
    if (old && !same(target, old))
      box.append(el('p', `Bisher: ${old.exercise} · ${old.sets} · ${old.load} · RIR ${old.RIR}`));
    if (!old && data.current.plan) box.append(el('p', 'Neu im Vergleich zum gespeicherten Plan'));
    box.append(
      field('Sätze', target.sets, (v) => {
        target.sets = v;
        targetOperations?.push({ op: 'update', index, changes: { sets: v } });
      }),
      field('Gewicht', target.load, (v) => {
        target.load = v;
        targetOperations?.push({ op: 'update', index, changes: { load: v } });
      }),
      field('RIR', target.RIR, (v) => {
        target.RIR = v;
        targetOperations?.push({ op: 'update', index, changes: { RIR: v } });
      }),
    );
    const sets = data.comparable?.sets.filter(
      (set) => set.exercise.trim().toLowerCase() === target.exercise.trim().toLowerCase(),
    );
    box.append(
      el(
        'p',
        sets?.length
          ? `■ Zuletzt ${data.comparable?.date}: ${sets.map((set) => [set.reps, set.load, set.RIR && `RIR ${set.RIR}`].filter(Boolean).join(' · ')).join('; ')}`
          : 'Zuletzt: keine passenden Sätze',
      ),
    );
    box.append(
      button(
        'Übung entfernen',
        () => {
          plan.gym.targets.splice(index, 1);
          render();
        },
        state !== 'open',
      ),
    );
    gym.append(box);
  }
  if (data.current.plan && data.current.plan.gym.targets.length > plan.gym.targets.length)
    gym.append(
      el(
        'p',
        `Bisher ${data.current.plan.gym.targets.length} Übungen; jetzt ${plan.gym.targets.length}.`,
      ),
    );
  if (!data.comparable) gym.append(el('p', 'Kein vergleichbares Training gefunden.'));
  container.append(gym);
  const ride = el('section');
  const rideHeading = el('h2', '○ Rad');
  rideHeading.className = 'ride';
  ride.append(rideHeading);
  if (plan.ride.planned) {
    ride.append(el('p', `${plan.ride.type} · RPE ${plan.ride.targets.RPE || 'kein Ziel'}`));
    const old = data.current.plan?.ride;
    if (old && !same(plan.ride, old))
      ride.append(
        el(
          'p',
          `Bisher: ${old.planned ? `${old.type}, ${old.targets.duration_min || 'kein Ziel'} min, ${old.targets.NP_W || 'kein Ziel'} W, RPE ${old.targets.RPE || 'kein Ziel'}` : 'keine Fahrt'}`,
        ),
      );
    ride.append(
      field(
        'Dauer (Minuten; 0 = kein Ziel)',
        plan.ride.targets.duration_min,
        (v) => {
          plan.ride.targets.duration_min = Number(v);
        },
        true,
      ),
      field(
        'Watt (0 = kein Ziel)',
        plan.ride.targets.NP_W,
        (v) => {
          plan.ride.targets.NP_W = Number(v);
        },
        true,
      ),
    );
  } else ride.append(el('p', 'Nicht geplant'));
  container.append(ride);
  const actions = el('footer');
  actions.append(
    button(
      'Speichern',
      () => {
        void save();
      },
      state !== 'open',
    ),
  );
  actions.append(
    button(
      'Im Chat ändern',
      () => {
        void changeInChat();
      },
      state === 'saving',
    ),
  );
  if (state === 'conflict' || state === 'uncertain')
    actions.append(
      button('Neuen Stand ansehen', () => {
        void checkCurrent();
      }),
    );
  container.append(actions);
}
class ToolError extends Error {}
async function call(name: string, args: Record<string, unknown>) {
  const result = await app.callServerTool({ name, arguments: args }, { timeout: 15000 });
  if (result.isError) {
    const message = result.content
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join(' ');
    throw new ToolError(message || 'Tool-Aufruf fehlgeschlagen');
  }
  if (!result.structuredContent) throw new Error('Tool-Antwort enthält keine Daten');
  return result.structuredContent;
}
async function checkCurrent(afterUncertain = false) {
  if (dataV2) {
    const previous = state;
    state = 'checking';
    notice = '';
    render();
    try {
      const current = await call('get_plan_v2', { date: dataV2.proposal.date });
      if (typeof current.revision !== 'number') throw new Error('Ungültige Revision');
      if (current.revision !== dataV2.current.revision) {
        const latest = current.day === null ? null : planV2.parse(current.day);
        latestPlanV2 = latest;
        latestRevisionV2 = current.revision;
        state = same(latest, dataV2.proposal) ? 'saved' : 'conflict';
        if (state === 'saved' && (afterUncertain || previous === 'uncertain')) {
          try {
            await app.updateModelContext({
              content: [
                {
                  type: 'text',
                  text: `Der gespeicherte Plan wurde bestätigt: ${JSON.stringify(current)}`,
                },
              ],
            });
          } catch {
            notice = 'Gespeichert. Der Chat konnte nicht automatisch informiert werden.';
          }
        }
      } else if (previous === 'conflict') {
        state = 'conflict';
      } else if (afterUncertain || previous === 'uncertain') {
        state = 'uncertain';
        notice =
          'Noch keine Änderung sichtbar. Ein laufender Speicherauftrag könnte später eintreffen; bitte nicht erneut speichern.';
      } else state = 'open';
    } catch {
      state = previous === 'uncertain' ? 'uncertain' : 'unavailable';
    }
    render();
    return;
  }
  const previous = state;
  state = 'checking';
  notice = '';
  render();
  try {
    const current = await call('get_daily_plan', { date: plan.date });
    if (typeof current.revision !== 'number') throw new Error('Ungültige Revision');
    if (current.revision !== data.current.revision) {
      state = same(current.plan, plan) ? 'saved' : 'conflict';
      if (state === 'conflict')
        notice = `Aktueller Stand (Revision ${current.revision}): ${JSON.stringify(current.plan)}`;
      else if (afterUncertain || previous === 'uncertain') {
        try {
          await app.updateModelContext({
            content: [
              {
                type: 'text',
                text: `Der gespeicherte Plan wurde bestätigt: ${JSON.stringify(current)}`,
              },
            ],
          });
        } catch {
          notice = 'Gespeichert. Der Chat konnte nicht automatisch informiert werden.';
        }
      }
    } else if (previous === 'conflict') {
      state = 'conflict';
      notice = 'Der Konflikt ist noch nicht geklärt. Bitte den Vorschlag im Chat neu erstellen.';
    } else if (afterUncertain || previous === 'uncertain') {
      state = 'uncertain';
      notice =
        'Noch keine Änderung sichtbar. Ein laufender Speicherauftrag könnte später eintreffen; bitte nicht erneut speichern.';
    } else state = 'open';
  } catch {
    state = previous === 'uncertain' ? 'uncertain' : 'unavailable';
  }
  render();
}
async function save() {
  if (state !== 'open') return;
  state = 'saving';
  notice = '';
  render();
  try {
    const result = dataV2
      ? await call('save_plan_v2', { plan: dataV2.proposal, revision: dataV2.current.revision })
      : await call('save_daily_plan', {
          plan,
          revision: data.current.revision,
          ...(targetOperations?.length ? { targetOperations } : {}),
        });
    state = 'saved';
    try {
      await app.updateModelContext({
        content: [
          { type: 'text', text: `Der Nutzer hat den Plan gespeichert: ${JSON.stringify(result)}` },
        ],
      });
    } catch {
      notice = 'Gespeichert. Der Chat konnte nicht automatisch informiert werden.';
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/conflict|changed/i.test(message)) {
      state = 'conflict';
      notice = 'Der Plan hat sich geändert. Bitte den neuen Stand ansehen.';
    } else if (
      error instanceof ToolError &&
      /^(Invalid data at |Each gym\.targets entry|The plan contains historical fields)/.test(
        message,
      )
    ) {
      state = 'open';
      notice = `Nicht gespeichert: ${message}`;
    } else {
      state = 'uncertain';
      notice = `Speichern nicht bestätigt: ${message}. Der aktuelle Stand wird geprüft.`;
      render();
      await checkCurrent(true);
      return;
    }
  }
  render();
}
async function changeInChat() {
  try {
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text: dataV2
            ? `${state === 'saved' ? 'Gespeicherter Plan' : 'Nicht gespeicherter Vorschlag'}: ${JSON.stringify(dataV2.proposal)}. Ursprüngliche Revision: ${dataV2.current.revision}.`
            : `${state === 'saved' ? 'Gespeicherter Plan' : 'Bearbeiteter, nicht gespeicherter Vorschlag'}: ${JSON.stringify(plan)}. Ursprüngliche Revision: ${data.current.revision}. Übungsoperationen: ${JSON.stringify(targetOperations ?? [])}`,
        },
      ],
    });
    await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: 'Bitte diesen Tagesplan im Chat weiter bearbeiten.' }],
    });
  } catch {
    notice = 'Der Vorschlag konnte nicht an den Chat übergeben werden.';
    render();
  }
}
app.ontoolresult = (result) => {
  if (!result.structuredContent) return;
  if (
    (result.structuredContent.proposal as { version?: unknown } | undefined)?.version ===
    'DAY_PLAN v2'
  ) {
    dataV2 = result.structuredContent as ProposalV2;
    latestPlanV2 = undefined;
    latestRevisionV2 = undefined;
    state = 'checking';
    render();
    void checkCurrent();
    return;
  }
  dataV2 = undefined;
  data = result.structuredContent as Proposal;
  plan = structuredClone(data.proposal);
  targetOperations = data.targetOperations
    ? structuredClone(data.targetOperations)
    : data.current.plan && same(data.current.plan.gym.targets, plan.gym.targets)
      ? []
      : undefined;
  render();
  void checkCurrent();
};
app.onhostcontextchanged = (context) => {
  if (context.theme) document.documentElement.dataset.theme = context.theme;
};
void app
  .connect()
  .then(() => {
    const theme = app.getHostContext()?.theme;
    if (theme) document.documentElement.dataset.theme = theme;
  })
  .catch(() => {
    container.textContent = 'Verbindung zur Plan-Freigabe fehlgeschlagen.';
  });
