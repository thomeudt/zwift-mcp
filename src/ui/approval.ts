import { App } from '@modelcontextprotocol/ext-apps';
import type { DailyPlan, PlanTargetOperation } from '../engine/dailyPlan.js';
import type { PlanV2 } from '../engine/sessionV2.js';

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
let targetOperations: PlanTargetOperation[] | undefined;
let state: State = 'checking';
let notice = '';
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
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
    container.append(el('h1', `${dataV2.proposal.date} · Tagesplan v2`));
    container.append(el('p', dataV2.reason));
    const message = el(
      'p',
      notice ||
        (
          {
            checking: 'Aktuellen Plan prüfen …',
            open: 'Vorschlag – noch nicht gespeichert.',
            saving: 'Plan wird gespeichert …',
            saved: 'Gespeichert',
            conflict: 'Der Plan hat sich geändert. Bitte einen neuen Vorschlag erstellen.',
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
        'Nur der lokale Plan wird geändert. Ist-Daten und externe Workouts bleiben unverändert.',
      ),
      el('h2', `Gespeicherter Plan · Revision ${dataV2.current.revision}`),
      el('pre', JSON.stringify(dataV2.current.plan, null, 2)),
      el('h2', 'Vollständiger Vorschlag'),
      el('pre', JSON.stringify(dataV2.proposal, null, 2)),
    );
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
        state = same(current.day, dataV2.proposal) ? 'saved' : 'conflict';
        if (state === 'conflict')
          notice = `Aktueller Stand (Revision ${current.revision}): ${JSON.stringify(current.day)}`;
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
