import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { tools } from './tools.js';
import { week, type Context } from './context.js';
import { planAppMime, planAppUri } from './planAppResource.js';
export function register(ctx: Context) {
  const server = new McpServer({ name: 'zwift-mcp', version: '0.1.0' });
  tools(server, ctx);
  const json = (uri: URL, value: unknown) => ({
    contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(value) }],
  });
  server.registerResource(
    'daily-plan-approval',
    planAppUri,
    { mimeType: planAppMime, _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } } },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: planAppMime,
          text: await readFile(new URL('../../dist/ui/approval.html', import.meta.url), 'utf8'),
          _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
        },
      ],
    }),
  );
  server.registerResource(
    'zones',
    'zwift://athlete/zones',
    { mimeType: 'application/json' },
    async (uri) => json(uri, await ctx.planner.zones()),
  );
  server.registerResource(
    'week',
    'zwift://plan/week',
    { mimeType: 'application/json' },
    async (uri) => json(uri, await ctx.api.events(week(ctx.today))),
  );
  server.registerResource(
    'workout',
    new ResourceTemplate('zwift://workouts/{id}.zwo', { list: undefined }),
    { mimeType: 'application/xml' },
    async (uri, v) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/xml',
          text: (await ctx.planner.read(String(v.id))).xml,
        },
      ],
    }),
  );
  const prompt = (text: string) => ({
    messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }],
  });
  server.registerPrompt(
    'planning_interview',
    {
      description:
        'Start a structured, consent-based initial planning or plan-change conversation.',
      argsSchema: {
        request: z.string().max(2000).optional().describe('The user’s planning request.'),
      },
    },
    (x) =>
      prompt(
        'Call start_planning_interview first; do not specify mode unless the user explicitly chose it. ' +
          'Follow its guide, use the known information without inventing facts, and ask about missing topics one at a time. ' +
          'Do not save without explicit approval.' +
          (x.request ? ` User request: ${x.request}` : ''),
      ),
  );
  server.registerPrompt(
    'z2_session',
    {
      description: 'Build an endurance ride.',
      argsSchema: {
        duration_min: z.string().regex(/^[1-9]\d{0,2}$/),
        start_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      },
    },
    (x) =>
      prompt(
        'Use athlete_profile and workout_build to prepare a Zone 2 session for ' +
          x.duration_min +
          ' minutes starting at ' +
          x.start_time +
          '. Include warm-up and cooldown. Ask before scheduling.',
      ),
  );
  server.registerPrompt(
    'post_ride',
    {
      description: 'Analyze ride data only.',
      argsSchema: {
        activity_id: z
          .string()
          .regex(/^[\w-]+$/)
          .optional(),
      },
    },
    (x) =>
      prompt(
        'Use activity_get and activity_streams for ' +
          (x.activity_id ?? 'the most recent ride from activity_list') +
          '. Report only descriptive data analysis including power, heart rate and decoupling. No advice or writes.',
      ),
  );
  server.registerPrompt(
    'weekly_review',
    {
      description: 'Review cycling, gym sessions and weight.',
      argsSchema: { week_start: z.iso.date().optional() },
    },
    (x) =>
      prompt(
        'Review the seven days starting ' +
          (x.week_start ?? week(ctx.today).from) +
          ' using activity_list, training_load, log_list for gym sets and weight_series. Summarize trends and missing data.',
      ),
  );
  return server;
}
