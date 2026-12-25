import { it, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MetricCore } from '../src/adapters/metriccore.js';
import { Intervals } from '../src/adapters/intervals.js';
import { Planner } from '../src/mcp/planner.js';
import { tools } from '../src/mcp/tools.js';
import { config } from './config.js';

it('advertises v2 workout safety annotations and requires explicit confirmations', async () => {
  const metric = new MetricCore(config.METRICCORE_BASE_URL, async () => 'synthetic');
  const sync = vi.spyOn(metric, 'syncSessionWorkout');
  const release = vi.spyOn(metric, 'releaseSessionWorkout');
  const api = new Intervals(metric);
  const server = new McpServer({ name: 'synthetic', version: '1' });
  tools(server, {
    metric,
    api,
    planner: new Planner('synthetic', api, metric),
    today: '2026-03-10',
    c: config,
    sub: 'synthetic',
  });
  const client = new Client({ name: 'synthetic', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const listed = (await client.listTools()).tools;
    for (const name of ['preview_session_workout_v2', 'get_session_workout_status_v2']) {
      expect(listed.find((tool) => tool.name === name)?.annotations).toMatchObject({
        readOnlyHint: false,
        idempotentHint: true,
      });
    }
    for (const name of [
      'sync_session_workout_v2',
      'delete_session_workout_v2',
      'reconcile_session_workout_v2',
      'release_session_workout_v2',
    ]) {
      expect(listed.find((tool) => tool.name === name)?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      });
    }
    const result = await client.callTool({
      name: 'sync_session_workout_v2',
      arguments: {
        date: '2026-03-10',
        session_id: 'p',
        revision: 1,
        athlete_id: 'account',
        workout_type: 'WORKOUT',
        reviewed_operation: null,
        confirmed: false,
      },
    });
    expect(result.isError).toBe(true);
    expect(sync).not.toHaveBeenCalled();
    const unsafeRelease = await client.callTool({
      name: 'release_session_workout_v2',
      arguments: {
        date: '2026-03-10',
        session_id: 'p',
        operation_id: 'op',
        confirmed: true,
        provider_inspected: true,
        prior_processes_stopped: false,
        acknowledge_delayed_write: true,
      },
    });
    expect(unsafeRelease.isError).toBe(true);
    expect(release).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await server.close();
  }
});
