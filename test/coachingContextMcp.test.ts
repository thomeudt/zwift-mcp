import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, expect, it, vi } from 'vitest';
import { MetricCore } from '../src/adapters/metriccore.js';
import { Intervals } from '../src/adapters/intervals.js';
import { coachingContextOutput } from '../src/engine/coachingContext.js';
import { coachingHealthContextSchema } from '../src/engine/healthContext.js';
import { Planner } from '../src/mcp/planner.js';
import { tools } from '../src/mcp/tools.js';
import { config } from './config.js';

const date = '2027-01-02';
const health = coachingHealthContextSchema.parse({
  sharing_enabled: true as const,
  providers: [
    {
      provider: 'apple_health',
      timezone: 'Europe/Berlin',
      items: [
        {
          date,
          timezone: 'Europe/Berlin',
          measurements: [
            {
              metric: 'hrv_sdnn',
              value: 48,
              unit: 'ms',
              aggregation_method: 'median',
              observation_count: 2,
              sources: [{ name: 'Apple Watch', bundle_identifier: 'example.bundle' }],
              coverage: 'complete',
              latest_measurement_at: `${date}T05:30:00Z`,
              missing: false,
              stale: false,
            },
          ],
          missing: [],
          stale: [],
        },
      ],
    },
  ],
});

afterEach(() => vi.useRealTimers());

it('advertises the read-only health output and serializes the same safe data in both MCP outputs', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2027-01-02T12:00:00Z'));
  const c = { ...config, METRICCORE_SCOPES: [...config.METRICCORE_SCOPES, 'health:read'] };
  const metric = new MetricCore(c.METRICCORE_BASE_URL, async () => 'synthetic');
  vi.spyOn(metric, 'coachingContext').mockResolvedValue({
    as_of: date,
    history: { from: '2026-12-06', to: date },
    planning_horizon: { from: date, to: '2027-01-08' },
    strategy: {
      plan_id: null,
      revision: null,
      targets: { ftp_w: null, weight_kg: null, body_comp: null },
    },
    readiness: { sleep_h: { value: 6 }, recent_weights: [{ value: 79 }] },
    strength: {
      recent_sessions: [],
      weekly: [],
      v2_sessions: [
        {
          session_id: 'strength',
          sets: [{ set_id: 'set-1', recorded_name: 'Synthetic press', rir: 4, rir_at_least: true }],
        },
      ],
    },
    cycling: {
      planner_ftp: { reference_ftp: null, working_ftp: null, updated_at: null },
      manual_observations: [],
    },
    planning: { today: null, upcoming: [], recent_comparison: [], missing_dates: [] },
    data_quality: { duplicate_dates: [], invalid_records: [], limitations: [] },
    health,
    healthSectionStatus: 'available',
  });
  const api = new Intervals(metric);
  vi.spyOn(api, 'contextProfile').mockRejectedValue(new Error('synthetic unavailable'));
  vi.spyOn(api, 'contextActivities').mockRejectedValue(new Error('synthetic unavailable'));
  vi.spyOn(api, 'load').mockRejectedValue(new Error('synthetic unavailable'));
  vi.spyOn(api, 'contextEvents').mockRejectedValue(new Error('synthetic unavailable'));
  const server = new McpServer({ name: 'synthetic', version: '1' });
  tools(server, {
    metric,
    api,
    planner: new Planner('synthetic', api, metric),
    today: date,
    c,
    sub: 'synthetic',
  });
  const client = new Client({ name: 'synthetic', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const listed = (await client.listTools()).tools;
    const tool = listed.find((item) => item.name === 'get_coaching_context');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true });
    expect(tool?.description).toContain('daily_series');
    expect(tool?.description).toContain('RIR 4+');
    expect(tool?.outputSchema?.properties).toHaveProperty('health');
    expect(tool?.inputSchema?.properties).toHaveProperty('health_detail');
    const result = await client.callTool({
      name: 'get_coaching_context',
      arguments: { date, history_days: 28, planning_days: 7, timezone: 'Europe/Berlin' },
    });
    expect(result.isError).not.toBe(true);
    const structured = coachingContextOutput.parse(result.structuredContent);
    const textBlock = Array.isArray(result.content)
      ? result.content.find(
          (block): block is { type: 'text'; text: string } =>
            typeof block === 'object' &&
            block !== null &&
            'type' in block &&
            block.type === 'text' &&
            'text' in block &&
            typeof block.text === 'string',
        )
      : undefined;
    expect(textBlock).toBeDefined();
    const text = JSON.parse(textBlock!.text);
    expect(structured.health?.providers[0]).not.toHaveProperty('items');
    expect(structured.health?.providers[0]?.trends).toBeUndefined();
    expect(structured.data_quality.ignored_health_fields).toBeUndefined();
    expect(text).toEqual(structured);
    expect(structured.strength.v2_sessions).toEqual([
      {
        session_id: 'strength',
        sets: [{ set_id: 'set-1', recorded_name: 'Synthetic press', rir: 4, rir_at_least: true }],
      },
    ]);
    expect(result.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: 'Set set-1: RIR 4+' })]),
    );
    expect(structured.data_quality.unavailable_sources).toHaveLength(4);
    expect(JSON.stringify({ structured, text })).not.toContain('raw_healthkit_sample');

    const fullResult = await client.callTool({
      name: 'get_coaching_context',
      arguments: {
        date,
        history_days: 28,
        planning_days: 7,
        timezone: 'Europe/Berlin',
        health_detail: 'full',
      },
    });
    expect(fullResult.isError).not.toBe(true);
    const fullStructured = coachingContextOutput.parse(fullResult.structuredContent);
    expect(fullStructured.health).toEqual(health);
  } finally {
    await client.close();
    await server.close();
  }
});
