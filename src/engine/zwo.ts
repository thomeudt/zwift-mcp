import type { Workout } from './workout.js';
const escape = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
export function zwo(w: Workout) {
  const blocks = w.steps.map((s) => {
    let tag: string, attrs: Record<string, number | undefined>;
    switch (s.type) {
      case 'intervals':
        tag = 'IntervalsT';
        attrs = {
          Repeat: s.repeat,
          OnDuration: s.on.sec,
          OffDuration: s.off.sec,
          OnPower: s.on.power,
          OffPower: s.off.power,
          Cadence: s.on.cadence,
          CadenceResting: s.off.cadence,
        };
        break;
      case 'steady':
        tag = 'SteadyState';
        attrs = { Duration: s.sec, Power: s.power, Cadence: s.cadence };
        break;
      case 'free':
        tag = 'FreeRide';
        attrs = { Duration: s.sec };
        break;
      default:
        tag = { warmup: 'Warmup', ramp: 'Ramp', cooldown: 'Cooldown' }[s.type];
        attrs = { Duration: s.sec, PowerLow: s.from, PowerHigh: s.to, Cadence: s.cadence };
    }
    const attributes = Object.entries(attrs)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => k + '="' + v + '"')
      .join(' ');
    return (
      '<' +
      tag +
      ' ' +
      attributes +
      (s.text
        ? '><textevent timeoffset="0" message="' + escape(s.text) + '"/></' + tag + '>'
        : '/>')
    );
  });
  return (
    '<workout_file><author>zwift-mcp</author><name>' +
    escape(w.name) +
    '</name><description>' +
    escape(w.description ?? '') +
    '</description><sportType>bike</sportType><tags/><workout>' +
    blocks.join('') +
    '</workout></workout_file>'
  );
}
