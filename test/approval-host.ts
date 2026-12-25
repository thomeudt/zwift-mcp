import { AppBridge, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge';
import fixture from './fixtures/day-plan.json' with { type: 'json' };

const frame = document.querySelector('iframe');
if (!frame) throw new Error('Missing app iframe');
let current: { plan: typeof fixture | null; revision: number } = { plan: null, revision: 0 };
const bridge = new AppBridge(null, { name: 'Local test host', version: '1' }, { serverTools: {} });
bridge.oncalltool = async ({ name, arguments: args }) => {
  if (name === 'get_daily_plan') return { content: [], structuredContent: current };
  if (name === 'save_daily_plan') {
    current = { plan: args?.plan as typeof fixture, revision: 1 };
    return { content: [], structuredContent: current };
  }
  return { isError: true, content: [{ type: 'text', text: 'Unknown tool' }] };
};
bridge.onmessage = async () => ({});
bridge.onupdatemodelcontext = async () => ({});
bridge.oninitialized = () => {
  void (async () => {
    await bridge.sendToolInput({ arguments: { plan: fixture, revision: 0, reason: 'Test' } });
    await bridge.sendToolResult({
      content: [{ type: 'text', text: 'Test' }],
      structuredContent: {
        proposal: fixture,
        current,
        comparable: null,
        reason: 'Synthetischer Testvorschlag',
        has_actuals: false,
      },
    });
  })();
};
if (!frame.contentWindow) throw new Error('Missing iframe window');
void bridge.connect(new PostMessageTransport(frame.contentWindow, frame.contentWindow)).then(() => {
  frame.src = '/approval.html';
});
