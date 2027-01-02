import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { tools } from '../src/mcp/tools.ts';

const mock = vi.hoisted(() => ({ instance: null }));
vi.mock('@modelcontextprotocol/ext-apps', () => ({
  App: class {
    constructor() {
      mock.instance = this;
    }
    connect = vi.fn(async () => {});
    getHostContext = vi.fn(() => ({}));
    callServerTool = vi.fn();
    updateModelContext = vi.fn(async () => ({}));
    sendMessage = vi.fn(async () => ({}));
  },
}));

const planFixture = JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8'));
const wait = () => new Promise((resolve) => setTimeout(resolve, 0));
const v2Exercise = (name, id, value = 60) => ({
  ...(id ? { exercise_id: id } : {}),
  recorded_name: name,
  sets: [
    {
      type: 'working',
      count: 3,
      reps: { min: 6, max: 8 },
      load: { value, unit: 'kg' },
      rir: 2,
    },
  ],
});
const v2Session = (exercises) => ({
  session_id: 'strength',
  sport: 'gym',
  objective: 'Unterkörper',
  exercises,
});
const v2Plan = (sessions, date = '2027-01-02') => ({
  version: 'DAY_PLAN v2',
  date,
  status: 'planned',
  sessions,
});
async function openV2(proposal, current = { plan: null, revision: 0 }) {
  await import('../src/ui/approval.ts');
  mock.instance.callServerTool.mockResolvedValue({
    structuredContent: { day: current.plan, revision: current.revision },
  });
  mock.instance.ontoolresult({
    structuredContent: {
      proposal,
      current: { plan: current.plan, revision: current.revision },
      reason: 'Grund für den Vorschlag',
    },
  });
  await wait();
}
let dom;
let document;
let plan;
let current;
function button(name) {
  return [...document.querySelectorAll('button')].find((item) => item.textContent === name);
}
beforeEach(() => {
  vi.resetModules();
  dom = new JSDOM('<main id="app"></main>', { url: 'https://app.test' });
  document = dom.window.document;
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('window', dom.window);
  plan = structuredClone(planFixture);
  current = { plan: null, revision: 0 };
});
afterEach(() => {
  dom.window.close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('edits safely and preserves hidden fields while preventing duplicate saves', async () => {
  plan.gym.targets[0].exercise = '<img src=x onerror=alert(1)> & Row';
  await import('../src/ui/approval.ts');
  let resolveSave;
  mock.instance.callServerTool.mockImplementation(({ name }) =>
    name === 'get_daily_plan'
      ? Promise.resolve({ structuredContent: current })
      : new Promise((resolve) => {
          resolveSave = resolve;
        }),
  );
  mock.instance.ontoolresult({
    structuredContent: {
      proposal: plan,
      current: { plan: null, revision: 0 },
      comparable: null,
      reason: 'Grund',
      has_actuals: true,
    },
  });
  await wait();
  expect(document.querySelector('img')).toBeNull();
  expect(document.body.textContent).toContain('<img src=x onerror=alert(1)> & Row');
  const input = [...document.querySelectorAll('label')]
    .find((label) => label.textContent === 'Gewicht')
    .querySelector('input');
  input.value = 'Machine Stack-2';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  button('Speichern').click();
  button('Speichern').click();
  const saves = mock.instance.callServerTool.mock.calls.filter(
    ([arg]) => arg.name === 'save_daily_plan',
  );
  expect(saves).toHaveLength(1);
  expect(saves[0][0].arguments.plan).toMatchObject({
    nutrition: plan.nutrition,
    supps: plan.supps,
    plan_notes: plan.plan_notes,
    gym: { targets: [{ load: 'Machine Stack-2' }] },
  });
  resolveSave({ structuredContent: { plan: saves[0][0].arguments.plan, revision: 1 } });
  await wait();
  expect(document.body.textContent).toContain('Gespeichert');
  expect(button('Speichern').disabled).toBe(true);
});

it('shows explicit target removals and sends the reviewed operations with card edits', async () => {
  const removed = {
    ...structuredClone(plan.gym.targets[0]),
    exercise: 'Alt',
    vendor: { keep: true },
  };
  current = {
    plan: {
      ...structuredClone(plan),
      gym: { ...plan.gym, targets: [removed, plan.gym.targets[0]] },
    },
    revision: 3,
  };
  await import('../src/ui/approval.ts');
  mock.instance.callServerTool.mockImplementation(async ({ name, arguments: args }) =>
    name === 'get_daily_plan'
      ? { structuredContent: current }
      : { structuredContent: { plan: args.plan, revision: 4 } },
  );
  mock.instance.ontoolresult({
    structuredContent: {
      proposal: plan,
      current,
      comparable: null,
      reason: 'Grund',
      has_actuals: false,
      targetOperations: [{ op: 'remove', index: 0 }],
    },
  });
  await wait();
  expect(document.body.textContent).toContain('einschließlich ihrer Zusatzdaten gelöscht');
  const input = [...document.querySelectorAll('label')]
    .find((label) => label.textContent === 'Gewicht')
    .querySelector('input');
  input.value = '50';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  button('Speichern').click();
  await wait();
  const save = mock.instance.callServerTool.mock.calls.find(
    ([arg]) => arg.name === 'save_daily_plan',
  )[0];
  expect(save.arguments.targetOperations).toEqual([
    { op: 'remove', index: 0 },
    { op: 'update', index: 0, changes: { load: '50' } },
  ]);
  expect(save.arguments.revision).toBe(3);
});

it('keeps edits on conflict and never overwrites', async () => {
  await import('../src/ui/approval.ts');
  mock.instance.callServerTool.mockImplementation(async ({ name }) =>
    name === 'get_daily_plan'
      ? { structuredContent: current }
      : { isError: true, content: [{ type: 'text', text: 'Daily plan conflict' }] },
  );
  mock.instance.ontoolresult({
    structuredContent: {
      proposal: plan,
      current: { plan: null, revision: 0 },
      comparable: null,
      reason: 'Grund',
      has_actuals: false,
    },
  });
  await wait();
  const input = [...document.querySelectorAll('label')]
    .find((label) => label.textContent === 'Gewicht')
    .querySelector('input');
  input.value = '47 kg';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  button('Speichern').click();
  await wait();
  expect(document.body.textContent).toContain('geändert');
  expect(
    [...document.querySelectorAll('label')]
      .find((label) => label.textContent === 'Gewicht')
      .querySelector('input').value,
  ).toBe('47 kg');
  expect(button('Neuen Stand ansehen')).toBeDefined();
  expect(button('Speichern').disabled).toBe(true);
});

it('recognizes a completed write when the save response times out', async () => {
  await import('../src/ui/approval.ts');
  mock.instance.callServerTool.mockImplementation(async ({ name }) => {
    if (name === 'get_daily_plan') return { structuredContent: current };
    current = { plan, revision: 1 };
    throw new Error('timeout');
  });
  mock.instance.ontoolresult({
    structuredContent: {
      proposal: plan,
      current: { plan: null, revision: 0 },
      comparable: null,
      reason: 'Grund',
      has_actuals: false,
    },
  });
  await wait();
  button('Speichern').click();
  await wait();
  expect(document.body.textContent).toContain('Gespeichert');
  expect(button('Speichern').disabled).toBe(true);
});

it('checks after an uncertain save and blocks retry if no change is visible', async () => {
  await import('../src/ui/approval.ts');
  mock.instance.callServerTool.mockImplementation(async ({ name }) => {
    if (name === 'get_daily_plan') return { structuredContent: current };
    throw new Error('timeout');
  });
  mock.instance.ontoolresult({
    structuredContent: {
      proposal: plan,
      current: { plan: null, revision: 0 },
      comparable: null,
      reason: 'Grund',
      has_actuals: false,
    },
  });
  await wait();
  button('Speichern').click();
  await wait();
  expect(
    mock.instance.callServerTool.mock.calls.filter(([arg]) => arg.name === 'get_daily_plan'),
  ).toHaveLength(2);
  expect(document.body.textContent).toContain('nicht erneut speichern');
  expect(button('Speichern').disabled).toBe(true);
});

it('recognizes an already saved proposal when reopening', async () => {
  await import('../src/ui/approval.ts');
  mock.instance.callServerTool.mockResolvedValue({ structuredContent: { plan, revision: 1 } });
  mock.instance.ontoolresult({
    structuredContent: {
      proposal: plan,
      current: { plan: null, revision: 0 },
      comparable: null,
      reason: 'Grund',
      has_actuals: false,
    },
  });
  await wait();
  expect(document.body.textContent).toContain('Gespeichert');
  expect(button('Speichern').disabled).toBe(true);
});
it('shows a readable v2 plan and keeps raw data inside closed technical details', async () => {
  const proposal = {
    version: 'DAY_PLAN v2',
    date: '2027-01-02',
    status: 'planned',
    sessions: [
      {
        session_id: 'p1',
        sport: 'gym',
        objective: 'Unterkörper B',
        exercises: [
          {
            exercise_id: 'squat',
            recorded_name: '<img src=x>',
            sets: [
              {
                type: 'working',
                count: 3,
                reps: { min: 6, max: 8 },
                load: { value: 67.5, unit: 'kg' },
                rir: 3,
                tempo: '3-1-1',
                rest_seconds: 120,
                legacy_text: 'zusätzlicher Satztext',
              },
            ],
          },
        ],
      },
      {
        session_id: 'p2',
        sport: 'cycling',
        duration_min: 60,
        intensity: 'locker',
        objective: 'Grundlage',
        exercises: [],
      },
    ],
    nutrition: { breakfast_desc: 'Haferflocken' },
    supplements: { creatine: '5 g' },
    notes: 'Vor dem Training trinken',
    unrecognized_field: 'muss sichtbar bleiben',
  };
  await import('../src/ui/approval.ts');
  mock.instance.callServerTool.mockImplementation(async ({ name, arguments: args }) =>
    name === 'get_plan_v2'
      ? { structuredContent: { day: null, revision: 0 } }
      : { structuredContent: { day: args.plan, revision: 1 } },
  );
  mock.instance.ontoolresult({
    structuredContent: { proposal, current: { plan: null, revision: 0 }, reason: 'Grund' },
  });
  await wait();
  expect(document.querySelector('img')).toBeNull();
  expect(document.body.textContent).toContain('<img src=x>');
  expect(document.body.textContent).toContain('Samstag, 2. Januar: Unterkörper B und Grundlage');
  expect(document.body.textContent).toContain('3 × 6–8');
  expect(document.body.textContent).toContain('67,5 kg');
  expect(document.body.textContent).toContain('Tempo: 3-1-1');
  expect(document.body.textContent).toContain('Vor dem Training trinken');
  expect(document.body.textContent).toContain('5 g');
  expect(document.body.textContent).toContain('muss sichtbar bleiben');
  expect(document.body.textContent).toContain('Workouts in Intervals.icu oder Zwift bleiben');
  expect(document.body.textContent).not.toContain('Tagesplan v2');
  expect(document.body.textContent).not.toContain('Revision 0');
  const technical = document.querySelector('details');
  expect(technical.open).toBe(false);
  expect(technical.querySelectorAll('pre')[1].textContent).toContain('"session_id": "p2"');
  const visible = document.body.textContent.replace(technical.textContent, '');
  expect(visible).not.toContain('"session_id"');
  expect(visible).not.toContain('Revision');
  button('Speichern').click();
  await wait();
  const writes = mock.instance.callServerTool.mock.calls.filter(
    ([arg]) => arg.name === 'save_plan_v2',
  );
  expect(writes).toHaveLength(1);
  expect(writes[0][0].arguments).toEqual({ plan: proposal, revision: 0 });
  expect(button('Speichern').disabled).toBe(true);
});

it('does not retry a v2 save with an uncertain outcome', async () => {
  const proposal = { version: 'DAY_PLAN v2', date: '2026-03-10', status: 'planned', sessions: [] };
  await import('../src/ui/approval.ts');
  mock.instance.callServerTool.mockImplementation(async ({ name }) => {
    if (name === 'get_plan_v2') return { structuredContent: { day: null, revision: 0 } };
    throw new Error('timeout');
  });
  mock.instance.ontoolresult({
    structuredContent: { proposal, current: { plan: null, revision: 0 }, reason: 'Grund' },
  });
  await wait();
  button('Speichern').click();
  await wait();
  expect(document.body.textContent).toContain('nicht erneut speichern');
  expect(button('Speichern').disabled).toBe(true);
});

it('matches v2 exercises by id, highlights changes, additions, removals, and reordering', async () => {
  const saved = v2Plan([
    v2Session([
      v2Exercise('Kniebeuge', 'squat', 60),
      v2Exercise('Rudern', 'row', 30),
      v2Exercise('Beinpresse', 'press', 80),
    ]),
  ]);
  const proposal = v2Plan([
    v2Session([
      v2Exercise('Rudern', 'row', 30),
      v2Exercise('Kniebeuge', 'squat', 67.5),
      v2Exercise('Ausfallschritt', 'lunge', 20),
    ]),
  ]);
  await openV2(proposal, { plan: saved, revision: 4 });
  expect(document.body.textContent).toContain('geändert');
  expect(document.body.textContent).toContain('60 kg');
  expect(document.body.textContent).toContain('67,5 kg');
  expect(document.body.textContent).toContain('Reihenfolge: 2 1 · geändert');
  expect(document.body.textContent).toContain('Beinpresse');
  expect(document.body.textContent).toContain('entfällt');
  expect(document.body.textContent).toContain('Ausfallschritt');
  const squatCard = [...document.querySelectorAll('.exercise-card')].find((card) =>
    card.querySelector('h4').textContent.includes('Kniebeuge'),
  );
  const struckSquatValues = [...squatCard.querySelectorAll('del')].map((item) => item.textContent);
  expect(struckSquatValues).toContain('60 kg');
  expect(struckSquatValues.some((value) => value.includes('3 × 6–8'))).toBe(false);
  expect(
    [...document.querySelectorAll('del')].some((item) => item.textContent.includes('Beinpresse')),
  ).toBe(true);
});

it('shows duplicate name matches side by side instead of guessing', async () => {
  const saved = v2Plan([
    v2Session([v2Exercise('Rudern', null, 30), v2Exercise('Rudern', null, 35)]),
  ]);
  const proposal = v2Plan([
    v2Session([v2Exercise('Rudern', null, 32), v2Exercise('Rudern', null, 37)]),
  ]);
  await openV2(proposal, { plan: saved, revision: 2 });
  expect(document.body.textContent).toContain('Nicht eindeutig zugeordnet');
  expect(document.body.textContent).toContain('Bisher');
  expect(document.body.textContent).toContain('Vorschlag');
});

it('falls back to an exact exercise name when identifiers do not match', async () => {
  const saved = v2Plan([v2Session([v2Exercise('Kniebeuge', 'old-id', 60)])]);
  const proposal = v2Plan([v2Session([v2Exercise('Kniebeuge', 'new-id', 67.5)])]);
  await openV2(proposal, { plan: saved, revision: 3 });
  expect(document.body.textContent).toContain('60 kg');
  expect(document.body.textContent).toContain('67,5 kg');
  expect(document.body.textContent).toContain('geändert');
  expect(document.body.textContent).not.toContain('entfällt');
});

it('shows a cycling-only day and its duration, intensity, and target', async () => {
  const proposal = v2Plan([
    {
      session_id: 'ride',
      sport: 'cycling',
      duration_min: 75,
      intensity: 'locker',
      objective: 'Grundlagenausdauer',
      exercises: [],
    },
  ]);
  await openV2(proposal);
  expect(document.body.textContent).toContain('Rad: Grundlagenausdauer');
  expect(document.body.textContent).toContain('75 Minuten');
  expect(document.body.textContent).toContain('locker');
});

it('renders a rest day without an empty session card', async () => {
  await openV2(v2Plan([]));
  expect(document.body.textContent).toContain('Ruhetag');
  expect(document.querySelector('.session-card')).toBeNull();
});

it('renders the latest readable plan after a revision conflict', async () => {
  const proposal = v2Plan([v2Session([v2Exercise('Kniebeuge', 'squat', 67.5)])]);
  const latest = v2Plan([v2Session([v2Exercise('Kniebeuge', 'squat', 70)])]);
  await import('../src/ui/approval.ts');
  mock.instance.callServerTool.mockResolvedValue({
    structuredContent: { day: latest, revision: 5 },
  });
  mock.instance.ontoolresult({
    structuredContent: {
      proposal,
      current: { plan: null, revision: 4 },
      reason: 'Grund für den Vorschlag',
    },
  });
  await wait();
  expect(document.body.textContent).toContain('Der Plan wurde inzwischen geändert');
  expect(document.body.textContent).toContain('Aktueller Stand');
  expect(document.body.textContent).toContain('70 kg');
  expect(document.body.textContent).toContain('67,5 kg');
  expect(
    document.body.textContent.replace(document.querySelector('details').textContent, ''),
  ).not.toContain('"session_id"');
});

it('creates a v2 approval proposal only against the current revision', async () => {
  const registered = new Map();
  const server = {
    registerTool: (name, metadata, handler) => registered.set(name, { metadata, handler }),
  };
  const plan = { version: 'DAY_PLAN v2', date: '2026-03-10', status: 'planned', sessions: [] };
  const sessionDay = vi.fn(async () => ({ day: null, revision: 0 }));
  tools(server, { metric: { sessionDay }, c: {}, today: plan.date });
  const proposal = registered.get('propose_plan_v2');
  expect(proposal.metadata._meta.ui.resourceUri).toBe(
    'ui://metriccore/daily-plan-approval-v1.html',
  );
  const result = await proposal.handler({ plan, revision: 0, reason: 'Grund' });
  expect(result.structuredContent).toEqual({
    proposal: plan,
    current: { plan: null, revision: 0 },
    reason: 'Grund',
  });
  const conflict = await proposal.handler({ plan, revision: 1, reason: 'Grund' });
  expect(conflict.isError).toBe(true);
  expect(conflict.content[0].text).toContain('changed');
  expect(sessionDay).toHaveBeenCalledTimes(2);
});

it('requires all explicit risk confirmations before releasing a workout operation', async () => {
  const registered = new Map();
  const server = {
    registerTool: (name, metadata, handler) => registered.set(name, { metadata, handler }),
  };
  const release = vi.fn(async () => ({ released: true, external_outcome: 'unknown' }));
  tools(server, {
    metric: { releaseSessionWorkout: release },
    c: {},
    today: '2026-03-10',
    sub: 'synthetic',
  });
  const handler = registered.get('release_session_workout_v2').handler;
  const args = {
    date: '2026-03-10',
    session_id: 'p',
    operation_id: 'op',
    confirmed: true,
    provider_inspected: true,
    prior_processes_stopped: true,
  };
  expect((await handler(args)).isError).toBe(true);
  expect(release).not.toHaveBeenCalled();
  const result = await handler({ ...args, acknowledge_delayed_write: true });
  expect(result.structuredContent).toEqual({ released: true, external_outcome: 'unknown' });
  expect(release).toHaveBeenCalledWith('2026-03-10', 'p', 'op');
});
