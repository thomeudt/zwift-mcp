import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { generateKeyPair, SignJWT, createLocalJWKSet, exportJWK } from 'jose';
import { it, expect, vi } from 'vitest';
import nock from 'nock';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/server.js';
import { Google } from '../src/auth/google.js';
import { hash, random, Store } from '../src/store/db.js';
import { config } from './config.js';

it.each(['DCR', 'CIMD'])(
  'connects via %s, lists tools, schedules and revokes reused grants',
  async (registration) => {
    const db = new Store(config);
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const google = new Google(
      config,
      db,
      createLocalJWKSet({ keys: [await exportJWK(publicKey)] }),
    );
    const id_token = await new SignJWT({ email: 'test@example.org', email_verified: true })
      .setSubject('42')
      .setAudience(config.GOOGLE_CLIENT_ID)
      .setIssuer('https://accounts.google.com')
      .setExpirationTime('1h')
      .setProtectedHeader({ alg: 'RS256' })
      .sign(privateKey);
    nock('https://oauth2.googleapis.com')
      .post('/token')
      .reply(200, { refresh_token: 'google-refresh', id_token });
    const { app, logger } = createApp(config, db, google);
    const handshake = vi.spyOn(logger, 'info');
    const listener = app.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const address = listener.address();
    if (!address || typeof address === 'string') throw Error();
    const base = 'http://127.0.0.1:' + address.port;
    const client = new Client({ name: 'test', version: '1' });
    try {
      const challenge = await fetch(base + '/mcp');
      expect(challenge.status).toBe(401);
      expect(challenge.headers.get('x-metriccore-morning-check')).toBe(
        'energy,soreness,discomfort',
      );
      expect(challenge.headers.get('www-authenticate')).toContain(
        config.PUBLIC_BASE_URL + '/.well-known/oauth-protected-resource',
      );
      expect(
        (await fetch(base + '/mcp', { headers: { origin: 'https://evil.test' } })).status,
      ).toBe(403);
      const meta = await fetch(base + '/.well-known/oauth-authorization-server/mcp');
      expect(await meta.json()).toMatchObject({ client_id_metadata_document_supported: true });
      const redirect_uri =
        registration === 'DCR'
          ? 'https://claude.ai/api/mcp/auth_callback'
          : 'https://chatgpt.com/connector_platform_oauth_redirect';
      let client_id: string;
      if (registration === 'DCR') {
        const register = await fetch(base + '/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ redirect_uris: [redirect_uri] }),
        });
        client_id = ((await register.json()) as { client_id: string }).client_id;
      } else {
        client_id = 'https://chatgpt.com/oauth/client.json';
        nock('https://chatgpt.com')
          .get('/oauth/client.json')
          .reply(200, {
            client_id,
            redirect_uris: [redirect_uri],
            token_endpoint_auth_methods_supported: ['private_key_jwt', 'none'],
            token_endpoint_auth_method: 'private_key_jwt',
          });
      }
      const verifier = random(),
        resource = config.PUBLIC_BASE_URL + '/mcp';
      const params = {
        client_id,
        redirect_uri,
        resource,
        code_challenge: hash(verifier),
        code_challenge_method: 'S256',
        response_type: 'code',
        state: 'client+state/encoded==',
        scope: 'mcp',
      };
      const auth = (redirect_uri: string) =>
        fetch(base + '/authorize?' + new URLSearchParams({ ...params, redirect_uri }), {
          redirect: 'manual',
        });
      expect((await auth(redirect_uri + '/extra')).status).toBe(400);
      const warning = vi.spyOn(logger, 'warn');
      const failed = await auth(redirect_uri);
      const failedState = new URL(failed.headers.get('location')!).searchParams.get('state');
      const rejected = await fetch(
        base + '/oauth/google/callback?code=private&state=' + failedState,
      );
      expect(rejected.status).toBe(403);
      expect(await rejected.json()).toEqual({ error: 'access_denied' });
      expect(warning.mock.calls).toEqual([
        [{ reason: 'browser_cookie' }, 'Google callback rejected'],
      ]);
      warning.mockRestore();
      const start = await auth(redirect_uri);
      const state = new URL(start.headers.get('location')!).searchParams.get('state');
      const callback = await fetch(base + '/oauth/google/callback?code=ok&state=' + state, {
        redirect: 'manual',
        headers: { cookie: start.headers.get('set-cookie')!.split(';')[0]! },
      });
      const redirect = new URL(callback.headers.get('location')!);
      expect(redirect.searchParams.get('state')).toBe(params.state);
      expect(redirect.searchParams.get('iss')).toBe(config.PUBLIC_BASE_URL);
      expect(redirect.origin + redirect.pathname).toBe(redirect_uri);
      const issue = (body: Record<string, string>) =>
        fetch(base + '/token', {
          method: 'POST',
          body: new URLSearchParams({ client_id, resource, ...body }),
        });
      const exchange = () =>
        issue({
          grant_type: 'authorization_code',
          code: redirect.searchParams.get('code')!,
          code_verifier: verifier,
          redirect_uri,
        });
      const tokens = (await (await exchange()).json()) as {
        access_token: string;
        refresh_token: string;
      };
      expect((await exchange()).status).toBe(400);
      const headers = { authorization: 'Bearer ' + tokens.access_token };
      const probe = await fetch(base + '/mcp', {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2026-07-28',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }),
      });
      expect(probe.status).toBe(400);
      expect(await probe.json()).toMatchObject({ error: { code: -32000 } });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers } }),
      );
      const tools = (await client.listTools()).tools;
      expect(tools.find((t) => t.name === 'log_write')?.inputSchema).toMatchObject({
        properties: {
          changes: {
            properties: {
              morning_check: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  energy: { type: 'string', minLength: 1, maxLength: 500 },
                  soreness: { type: 'string', minLength: 1, maxLength: 500 },
                  discomfort: { type: 'string', minLength: 1, maxLength: 500 },
                },
              },
            },
          },
        },
      });
      expect(tools).toHaveLength(26);
      expect(JSON.stringify(tools)).not.toContain('\\u{');

      expect(handshake.mock.calls).toEqual(
        expect.arrayContaining([
          [{ stage: 'token', status: 200 }, 'Connector handshake'],
          [{ stage: 'initialize', status: 200, hasAuthorization: true }, 'Connector handshake'],
          [
            {
              stage: 'server/discover',
              status: 400,
              hasAuthorization: true,
              unsupportedVersion: true,
            },
            'Connector handshake',
          ],
          [
            { stage: 'tools/list', status: 200, hasAuthorization: true, toolCount: 26 },
            'Connector handshake',
          ],
          [{ stage: 'mcp', status: 401, hasAuthorization: false }, 'Connector handshake'],
        ]),
      );
      expect(JSON.stringify(handshake.mock.calls)).not.toContain(tokens.access_token);
      handshake.mockRestore();
      expect(tools.find((t) => t.name === 'gym_append_sets')?.annotations?.readOnlyHint).toBe(
        false,
      );
      expect((await client.listPrompts()).prompts).toHaveLength(3);
      const workout = { name: 'Z2', steps: [{ type: 'steady', sec: 3600, power: 0.7 }] };
      const built = await client.callTool({ name: 'workout_build', arguments: workout });
      expect(built.structuredContent).toMatchObject({ duration_sec: 3600 });
      const { workout_id, uri } = built.structuredContent as { workout_id: string; uri: string };
      expect((await client.readResource({ uri })).contents[0]).toMatchObject({
        mimeType: 'application/xml',
        text: expect.stringContaining('Power="0.7"'),
      });
      expect(
        (
          await client.callTool({
            name: 'workout_build',
            arguments: { ...workout, steps: [{ type: 'free', sec: 21601 }] },
          })
        ).isError,
      ).toBe(true);
      const root = '/api/v1/athlete/i123';
      const api = nock('https://intervals.icu')
        .get(root)
        .reply(200, { weight: 78 })
        .get(root + '/sport-settings/Ride')
        .reply(200, { id: 5, ftp: 250, power_zones: [55, 75] })
        .post(root + '/events?upsertOnUid=true', (body) =>
          body.file_contents.includes('Power="0.728"'),
        )
        .reply(200, { id: 22 });
      expect(
        (
          await client.callTool({
            name: 'athlete_set_ftp',
            arguments: { ftp_w: 260, kind: 'work' },
          })
        ).structuredContent,
      ).toMatchObject({ factor: 1.04 });
      expect(
        (
          await client.callTool({
            name: 'workout_schedule',
            arguments: { workout_id, date: '2030-01-02' },
          })
        ).structuredContent,
      ).toMatchObject({ event_id: 22 });
      api.done();
      const date = '2026-03-10';
      const mc = nock(config.METRICCORE_BASE_URL, {
        reqheaders: { authorization: 'Bearer ' + id_token },
      })
        .get('/api/coach/dashboard?date=' + date)
        .reply(200, { snapshot: { ftp_target: 285 } })
        .get('/api/actuals?limit=30&offset=0')
        .reply(200, { items: [], pagination: { hasMore: false, nextOffset: null } })
        .post('/api/actuals', {
          date,
          gym: { sets: [{ exercise: 'Squat', reps: 8, load: 60 }], done: true },
        })
        .reply(201, { id: 5 });
      expect(
        (await client.callTool({ name: 'coach_dashboard', arguments: { date } })).structuredContent,
      ).toMatchObject({ ftp_target: 285 });
      expect(
        (
          await client.callTool({
            name: 'gym_append_sets',
            arguments: { date, sets: [{ exercise: 'Squat', reps: 8, load: 60 }] },
          })
        ).structuredContent,
      ).toMatchObject({ id: 5 });
      mc.done();
      const plan = JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8'));
      const path = '/api/daily-plans/' + plan.date;
      const plans = nock(config.METRICCORE_BASE_URL, {
        reqheaders: { authorization: 'Bearer ' + id_token },
      })
        .put(path, plan)
        .reply(200, { plan })
        .get(path)
        .twice()
        .reply(200, { plan })
        .get('/api/daily-plans?from=2026-12-19&to=2026-12-20')
        .reply(200, { items: [plan] })
        .get('/api/actuals?limit=30&offset=0')
        .reply(200, {
          items: [{ id: 7, date: plan.date, data: { date: plan.date, ride: { NP_W: 155 } } }],
          pagination: { hasMore: false, nextOffset: null },
        });
      const call = async (name: string, args: Record<string, unknown>) =>
        (await client.callTool({ name, arguments: args })).structuredContent;
      expect(tools.find((t) => t.name === 'save_daily_plan')?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      });
      expect(await call('save_daily_plan', { plan })).toMatchObject({ plan });
      expect(await call('get_daily_plan', { date: plan.date })).toMatchObject({ plan });
      expect(await call('list_daily_plans', { from: '2026-12-19', to: plan.date })).toEqual({
        items: [plan],
      });
      expect(await call('compare_daily_plan', { date: plan.date })).toMatchObject({
        comparison: { ride: { metrics: { NP_W: { delta: 5 } } } },
      });
      expect(
        (
          await client.callTool({
            name: 'save_daily_plan',
            arguments: { plan: { ...plan, gym: {} } },
          })
        ).isError,
      ).toBe(true);
      const revision = {
        plan_id: 'test-plan',
        expected_version: 1,
        version: 2,
        markdown: 'Build endurance',
      };
      const masterplan = nock(config.METRICCORE_BASE_URL, {
        reqheaders: { authorization: 'Bearer ' + id_token },
      })
        .get('/api/coach/masterplan?section=strategy&version=1')
        .reply(200, { plan_id: revision.plan_id, version: 1, markdown: 'Previous strategy' })
        .put('/api/coach/masterplan', revision)
        .reply(200, { plan_id: revision.plan_id, version: 2 })
        .put('/api/coach/masterplan', revision)
        .reply(409, { error: 'version_conflict' })
        .get('/api/coach/masterplan/history?limit=30&offset=0')
        .reply(200, { items: [{ version: 2 }, { version: 1 }] });
      expect(await call('get_masterplan', { section: 'strategy', version: 1 })).toMatchObject({
        version: 1,
      });
      expect(await call('save_masterplan', revision)).toMatchObject({ version: 2 });
      expect(
        (await client.callTool({ name: 'save_masterplan', arguments: revision })).isError,
      ).toBe(true);
      expect(await call('get_masterplan_history', {})).toEqual({
        items: [{ version: 2 }, { version: 1 }],
      });
      masterplan.done();
      plans.done();
      const refresh = (refresh_token: string) =>
        issue({ grant_type: 'refresh_token', refresh_token });
      const renewed = (await (await refresh(tokens.refresh_token)).json()) as {
        refresh_token: string;
      };
      expect(renewed.refresh_token).toBeTruthy();
      expect((await refresh(tokens.refresh_token)).status).toBe(400);
      expect((await refresh(renewed.refresh_token)).status).toBe(400);
      expect((await fetch(base + '/mcp', { headers })).status).toBe(401);
    } finally {
      await client.close();
      listener.close();
      listener.closeAllConnections();
      db.db.close();
    }
  },
);
