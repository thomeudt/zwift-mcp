import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { generateKeyPair, SignJWT, createLocalJWKSet, exportJWK } from 'jose';
import { it, expect, vi } from 'vitest';
import nock from 'nock';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { createApp } from '../src/server.js';
import { OIDC } from '../src/auth/oidc.js';
import { dailyPlan } from '../src/engine/dailyPlan.js';
import { hash, random, Store } from '../src/store/db.js';
import { config } from './config.js';

const upstreamAccess = 'metriccore-user-delegated-access';
const discovery = {
  issuer: config.OIDC_ISSUER,
  authorization_endpoint: config.OIDC_ISSUER + '/authorize',
  token_endpoint: config.OIDC_ISSUER + '/token',
  jwks_uri: config.OIDC_ISSUER + '/jwks',
  response_types_supported: ['code'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['client_secret_post'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  id_token_signing_alg_values_supported: ['RS256'],
};

it('serves an empty, unlogged health check and still logs MCP authentication failures', async () => {
  const db = new Store(config);
  const { app, logger } = createApp(config, db);
  const info = vi.spyOn(logger, 'info');
  const warn = vi.spyOn(logger, 'warn');
  const error = vi.spyOn(logger, 'error');
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string') throw Error();
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const health = await fetch(base + '/healthz');
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('');
    expect(info).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();

    const rejected = await fetch(base + '/mcp', {
      headers: { authorization: 'Bearer private-test-token' },
    });
    expect(rejected.status).toBe(401);
    expect(info).toHaveBeenCalledWith(
      { stage: 'mcp', status: 401, hasAuthorization: true },
      'Connector handshake',
    );
    expect(JSON.stringify(info.mock.calls)).not.toContain('private-test-token');
  } finally {
    info.mockRestore();
    warn.mockRestore();
    error.mockRestore();
    await new Promise<void>((resolve, reject) =>
      listener.close((closeError) => (closeError ? reject(closeError) : resolve())),
    );
    db.db.close();
  }
});

it('rate limits MCP requests by client IP before bearer authentication', async () => {
  const db = new Store(config);
  const { app } = createApp(config, db);
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string') throw Error();
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const request = (ip: string) =>
    fetch(url, {
      method: 'POST',
      headers: { authorization: 'Bearer invalid', 'x-forwarded-for': ip },
    });
  try {
    for (let count = 0; count < 120; count++) {
      const response = await request('203.0.113.1');
      expect(response.status).toBe(401);
      await response.body?.cancel();
    }
    const limited = await request('203.0.113.1');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    const other = await request('203.0.113.2');
    expect(other.status).toBe(401);
  } finally {
    await new Promise<void>((resolve, reject) =>
      listener.close((error) => (error ? reject(error) : resolve())),
    );
    db.db.close();
  }
});

it('allows only the fixed client origins or this server origin', async () => {
  const db = new Store(config);
  const { app } = createApp(
    { ...config, ALLOWED_REDIRECT_HOSTS: [...config.ALLOWED_REDIRECT_HOSTS, 'extra.example'] },
    db,
  );
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string') throw Error();
  const url = `http://127.0.0.1:${address.port}/mcp`;
  try {
    for (const origin of [
      'https://claude.ai',
      'https://chatgpt.com',
      'https://grok.com',
      config.PUBLIC_BASE_URL,
    ])
      expect((await fetch(url, { headers: { origin } })).status).toBe(401);
    for (const origin of [
      'https://grok.com.evil.test',
      'https://sub.grok.com',
      'http://grok.com',
      'https://evil.test',
      'https://extra.example',
    ])
      expect((await fetch(url, { headers: { origin } })).status).toBe(403);
  } finally {
    await new Promise<void>((resolve, reject) =>
      listener.close((error) => (error ? reject(error) : resolve())),
    );
    db.db.close();
  }
});

it('classifies registration and authorization rejections without logging URLs or secrets', async () => {
  const db = new Store(config);
  const { app, logger } = createApp(config, db);
  const warnings = vi.spyOn(logger, 'warn');
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string') throw Error();
  const base = `http://127.0.0.1:${address.port}`;
  const redirectUri = 'https://grok.com/connectors-oauth-exchange-code/';
  const register = (body: object) =>
    fetch(base + '/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  try {
    for (const [uri, host] of [
      ['https://grok.com.evil.test/path?code=private-code', 'grok.com.evil.test'],
      ['https://sub.grok.com/path', 'sub.grok.com'],
      ['http://grok.com/path', 'grok.com'],
      ['https://private-user:private-password@grok.com/path', 'grok.com'],
    ]) {
      const response = await register({ redirect_uris: [uri] });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: 'invalid_redirect_uri',
        error_description: expect.any(String),
      });
      expect(warnings).toHaveBeenLastCalledWith(
        { reason: 'redirect_uri_not_allowed', host },
        'Registration rejected',
      );
    }
    const malformed = await register({ redirect_uris: ['not a URL'] });
    expect(await malformed.json()).toMatchObject({ error: 'invalid_redirect_uri' });
    expect(warnings).toHaveBeenLastCalledWith(
      { reason: 'malformed_redirect_uri', host: '(unavailable)' },
      'Registration rejected',
    );
    const invalid = await register({ redirect_uris: [redirectUri], grant_types: ['password'] });
    expect(await invalid.json()).toEqual({ error: 'invalid_client_metadata' });
    expect(warnings).toHaveBeenLastCalledWith(
      { reason: 'invalid_client_metadata' },
      'Registration rejected',
    );
    const unsupportedMethod = await register({
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'private_key_jwt',
    });
    expect(await unsupportedMethod.json()).toEqual({ error: 'invalid_client_metadata' });
    let clientId = '';
    for (const method of ['client_secret_basic', 'client_secret_post', 'client_secret_jwt']) {
      const response = await register({
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: method,
        client_secret: 'private-client-secret',
      });
      expect(response.status).toBe(201);
      const result = (await response.json()) as {
        client_id: string;
        token_endpoint_auth_method: string;
        client_secret?: string;
      };
      expect(result.token_endpoint_auth_method).toBe('none');
      expect(result.client_secret).toBeUndefined();
      clientId = result.client_id;
    }
    const valid = {
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: config.PUBLIC_BASE_URL + '/mcp',
      response_type: 'code',
      code_challenge_method: 'S256',
      code_challenge: hash(random()),
      state: 'private-state',
    };
    for (const [change, reason] of [
      [{ redirect_uri: 'https://grok.com.evil.test/?code=private-code' }, 'invalid_redirect_uri'],
      [{ redirect_uri: redirectUri + 'other' }, 'redirect_uri_not_registered'],
      [{ resource: 'https://evil.test/?token=private-token' }, 'invalid_resource'],
      [{ client_id: 'unknown-client' }, 'invalid_client'],
      [{ code_challenge_method: 'plain' }, 'invalid_pkce'],
      [{ code_challenge: 'private-challenge' }, 'invalid_pkce'],
    ] as const) {
      const response = await fetch(
        base + '/authorize?' + new URLSearchParams({ ...valid, ...change }),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_request' });
      expect(warnings).toHaveBeenLastCalledWith({ reason }, 'Authorization request rejected');
    }
    const logged = JSON.stringify(warnings.mock.calls);
    for (const value of [
      'private-code',
      'private-token',
      'private-state',
      'private-client-secret',
      'private-user',
      'private-password',
      'private-challenge',
      'https://',
    ])
      expect(logged).not.toContain(value);
  } finally {
    warnings.mockRestore();
    await new Promise<void>((resolve, reject) =>
      listener.close((error) => (error ? reject(error) : resolve())),
    );
    db.db.close();
  }
});

it.each(['DCR', 'CIMD', 'Grok'])(
  'preserves MCP OAuth, registration, PKCE, metadata and tool schemas with %s',
  async (registration) => {
    const db = new Store(config);
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const oidc = new OIDC(config, db, createLocalJWKSet({ keys: [await exportJWK(publicKey)] }));
    nock(config.OIDC_ISSUER!).get('/.well-known/openid-configuration').reply(200, discovery);
    const { app, logger } = createApp(config, db, oidc);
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
      expect(await meta.json()).toMatchObject({
        issuer: config.PUBLIC_BASE_URL,
        client_id_metadata_document_supported: true,
        authorization_endpoint: config.PUBLIC_BASE_URL + '/authorize',
        token_endpoint: config.PUBLIC_BASE_URL + '/token',
      });
      const protectedResource = await fetch(base + '/.well-known/oauth-protected-resource/mcp');
      expect(SUPPORTED_PROTOCOL_VERSIONS).toContain('2025-11-25');
      expect(await protectedResource.json()).toMatchObject({
        resource: config.PUBLIC_BASE_URL + '/mcp',
        authorization_servers: [config.PUBLIC_BASE_URL],
        scopes_supported: ['mcp'],
      });
      const redirect_uri =
        registration === 'DCR'
          ? 'https://claude.ai/api/mcp/auth_callback'
          : registration === 'CIMD'
            ? 'https://chatgpt.com/connector_platform_oauth_redirect'
            : 'https://grok.com/connectors-oauth-exchange-code/';
      let client_id: string;
      if (registration !== 'CIMD') {
        const register = await fetch(base + '/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            redirect_uris: [redirect_uri],
            ...(registration === 'Grok' && { token_endpoint_auth_method: 'client_secret_basic' }),
          }),
        });
        expect(register.status).toBe(201);
        const registered = (await register.json()) as {
          client_id: string;
          token_endpoint_auth_method: string;
          client_secret?: string;
        };
        expect(registered.token_endpoint_auth_method).toBe('none');
        expect(registered.client_secret).toBeUndefined();
        client_id = registered.client_id;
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
      const verifier = random();
      const resource = config.PUBLIC_BASE_URL + '/mcp';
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
      const authorize = (uri = redirect_uri) =>
        fetch(base + '/authorize?' + new URLSearchParams({ ...params, redirect_uri: uri }), {
          redirect: 'manual',
        });
      expect((await authorize(redirect_uri + '/extra')).status).toBe(400);

      const warning = vi.spyOn(logger, 'warn');
      const missingCookie = await authorize();
      const rejectedState = new URL(missingCookie.headers.get('location')!).searchParams.get(
        'state',
      );
      const rejected = await fetch(base + '/oauth/callback?code=private&state=' + rejectedState);
      expect(rejected.status).toBe(403);
      expect(await rejected.json()).toEqual({ error: 'access_denied' });
      expect(warning.mock.calls).toEqual([
        [{ reason: 'browser_cookie' }, 'OIDC callback rejected'],
      ]);
      warning.mockRestore();

      const start = await authorize();
      const providerUrl = new URL(start.headers.get('location')!);
      expect(providerUrl.searchParams.get('resource')).toBe(
        config.METRICCORE_RESOURCE_URI ?? config.METRICCORE_BASE_URL + '/api',
      );
      expect(providerUrl.searchParams.get('code_challenge_method')).toBe('S256');
      const state = providerUrl.searchParams.get('state')!;
      const nonce = providerUrl.searchParams.get('nonce')!;
      const idToken = await new SignJWT({ nonce })
        .setSubject('42')
        .setAudience(config.OIDC_CLIENT_ID!)
        .setIssuer(config.OIDC_ISSUER!)
        .setIssuedAt()
        .setExpirationTime('1h')
        .setProtectedHeader({ alg: 'RS256' })
        .sign(privateKey);
      const tokenCall = nock(config.OIDC_ISSUER!)
        .post('/token')
        .reply(200, {
          access_token: upstreamAccess,
          refresh_token: 'oidc-refresh-secret',
          id_token: idToken,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: providerUrl.searchParams.get('scope'),
        });
      const callback = await fetch(
        base + '/oauth/callback?code=ok&state=' + encodeURIComponent(state),
        {
          redirect: 'manual',
          headers: { cookie: start.headers.get('set-cookie')!.split(';')[0]! },
        },
      );
      expect(callback.status).toBe(302);
      expect(tokenCall.isDone()).toBe(true);
      const redirect = new URL(callback.headers.get('location')!);
      expect(redirect.searchParams.get('state')).toBe(params.state);
      expect(redirect.searchParams.get('iss')).toBe(config.PUBLIC_BASE_URL);
      expect(redirect.origin + redirect.pathname).toBe(redirect_uri);
      const issue = (body: Record<string, string>) =>
        fetch(base + '/token', {
          method: 'POST',
          body: new URLSearchParams({ client_id, resource, ...body }),
        });
      if (registration === 'Grok')
        expect(
          (
            await issue({
              grant_type: 'authorization_code',
              code: 'unused',
              client_secret: 'not-accepted',
            })
          ).status,
        ).toBe(401);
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
      expect(tokens.access_token).not.toBe(upstreamAccess);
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
        required: expect.arrayContaining(['date', 'revision']),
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
      expect(tools).toHaveLength(50);
      for (const name of [
        'log_get',
        'get_plan_v2',
        'get_actuals_v2',
        'session_capabilities_v2',
        'get_session_timeline_v2',
        'preview_plan_move_v2',
      ])
        expect(tools.find((t) => t.name === name)?.annotations?.readOnlyHint).toBe(true);
      for (const name of [
        'save_plan_v2',
        'save_actuals_v2',
        'import_activity_v2',
        'set_workout_link_v2',
        'move_plan_v2',
        'sync_session_workout_v2',
        'delete_session_workout_v2',
        'reconcile_session_workout_v2',
        'cancel_prepared_session_workout_v2',
        'release_session_workout_v2',
      ])
        expect(tools.find((t) => t.name === name)?.annotations?.readOnlyHint).toBe(false);
      for (const name of [
        'start_planning_interview',
        'get_masterplan',
        'get_masterplan_history',
        'coach_dashboard',
        'get_exercise_registry_v2',
        'propose_plan_v2',
        'preview_session_workout_v2',
        'get_session_workout_status_v2',
      ])
        expect(tools.find((t) => t.name === name)?.annotations).toMatchObject({
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
        });
      expect(tools.find((t) => t.name === 'athlete_profile')?.annotations?.readOnlyHint).toBe(true);
      expect(tools.find((t) => t.name === 'get_coaching_context')?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      });
      expect(tools.find((t) => t.name === 'get_coaching_context')?.outputSchema?.required).toEqual(
        expect.arrayContaining([
          'schema_version',
          'strategy',
          'readiness',
          'cycling',
          'strength',
          'planning',
          'data_quality',
        ]),
      );
      expect(tools.find((t) => t.name === 'workout_schedule')?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      });
      for (const name of ['gym_append_sets', 'move_daily_plan', 'save_masterplan', 'log_write'])
        expect(tools.find((t) => t.name === name)?.annotations?.idempotentHint).toBe(false);
      expect(tools.find((t) => t.name === 'gym_append_sets')?.annotations?.destructiveHint).toBe(
        true,
      );
      expect(
        (await client.listPrompts()).prompts.some((item) => item.name === 'planning_interview'),
      ).toBe(true);
      expect(JSON.stringify(await client.getPrompt({ name: 'planning_interview' }))).toContain(
        'start_planning_interview',
      );
      const proposalTool = tools.find((t) => t.name === 'propose_daily_plan');
      expect(proposalTool?.annotations?.readOnlyHint).toBe(true);
      expect(proposalTool?._meta?.ui).toEqual({
        resourceUri: 'ui://metriccore/daily-plan-approval-v1.html',
      });
      const uiResource = await client.readResource({
        uri: 'ui://metriccore/daily-plan-approval-v1.html',
      });
      expect(uiResource.contents[0]?.mimeType).toBe('text/html;profile=mcp-app');
      expect(tools.find((t) => t.name === 'save_daily_plan')?.description).toContain(
        'split top and backoff',
      );
      expect(tools.find((t) => t.name === 'coach_dashboard')).toBeDefined();
      expect(tools.find((t) => t.name === 'save_daily_plan')?.inputSchema.required).toContain(
        'revision',
      );
      expect(tools.find((t) => t.name === 'move_daily_plan')?.description).toContain(
        'does not move workouts in Intervals.icu or Zwift',
      );

      const v2Plan = {
        version: 'DAY_PLAN v2',
        date: '2026-03-15',
        status: 'planned',
        sessions: [
          { session_id: 'p1', sport: 'strength', exercises: [] },
          { session_id: 'p2', sport: 'strength', exercises: [] },
        ],
      };
      const v2Calls = nock(config.METRICCORE_BASE_URL, {
        reqheaders: { authorization: 'Bearer ' + upstreamAccess },
      })
        .get('/api/v2/sessions/plans/2026-03-15')
        .reply(200, { day: v2Plan, revision: 1 })
        .get('/api/v2/sessions/capabilities')
        .reply(200, {
          versions: ['DAY_PLAN v2'],
          import_idempotency: true,
          cutover_date: null,
          default_format: 'v2',
        })
        .get('/api/v2/sessions/timeline')
        .query({
          kind: 'plan',
          from: '2026-03-15',
          to: '2026-03-15',
          limit: '2',
          offset: '0',
        })
        .reply(200, {
          kind: 'plan',
          items: [
            {
              source: 'v2',
              date: '2026-03-15',
              legacy_id: null,
              revision: 1,
              data: v2Plan,
            },
          ],
          pagination: { limit: 2, offset: 0, total: 1, hasMore: false, nextOffset: null },
        })
        .get('/api/v2/sessions/capabilities')
        .reply(200, {
          versions: ['DAY_PLAN v2'],
          import_idempotency: true,
          cutover_date: null,
          default_format: 'v2',
          write_access: 'approved',
          write_operations: { plan: 'approved' },
        })
        .put('/api/v2/sessions/plans/2026-03-15', v2Plan)
        .matchHeader('if-match', '1')
        .reply(200, { day: v2Plan, revision: 2 });
      const v2Read = await client.callTool({
        name: 'get_plan_v2',
        arguments: { date: v2Plan.date },
      });
      expect(v2Read.structuredContent).toMatchObject({ day: v2Plan, revision: 1 });
      const v2Save = await client.callTool({
        name: 'save_plan_v2',
        arguments: { plan: v2Plan, revision: 1 },
      });
      expect(v2Save.structuredContent).toMatchObject({ day: v2Plan, revision: 2 });
      v2Calls.done();

      const metricCore = nock(config.METRICCORE_BASE_URL, {
        reqheaders: { authorization: 'Bearer ' + upstreamAccess },
        badheaders: ['x-user-id', 'x-userid'],
      })
        .get('/api/integrations/intervals/config')
        .reply(200, { connected: true, athlete_id: 'private-athlete-id' })
        .get('/api/integrations/intervals/profile')
        .reply(200, { profile: { id: 5, ftp: 250, weight: 78 } })
        .get('/api/planner/ftp')
        .reply(200, { reference_ftp: 250, working_ftp: 260 });
      const profile = await client.callTool({ name: 'athlete_profile', arguments: {} });
      expect(profile.structuredContent).toMatchObject({ ftp: 250, working_ftp: 260 });
      expect(JSON.stringify(profile.structuredContent)).not.toContain('private-athlete-id');
      metricCore.done();

      const stateBefore = db.db.prepare('SELECT * FROM records ORDER BY namespace,id').all();
      const coachingReads = nock(config.METRICCORE_BASE_URL, {
        reqheaders: { authorization: 'Bearer ' + upstreamAccess },
        badheaders: ['x-user-id', 'x-userid'],
      })
        .get('/api/training/coaching-context')
        .query({
          date: '2026-03-15',
          history_days: '28',
          planning_days: '7',
          timezone: 'Europe/Berlin',
        })
        .reply(200, {
          as_of: '2026-03-15',
          history: { from: '2026-02-16', to: '2026-03-15' },
          planning_horizon: { from: '2026-03-15', to: '2026-03-21' },
          strategy: {
            plan_id: null,
            revision: null,
            targets: { ftp_w: null, weight_kg: null, body_comp: null },
          },
          readiness: {},
          strength: { recent_sessions: [], weekly: [] },
          cycling: {
            planner_ftp: { reference_ftp: null, working_ftp: null, updated_at: null },
            manual_observations: [],
          },
          planning: { today: null, upcoming: [], recent_comparison: [], missing_dates: [] },
          data_quality: { duplicate_dates: [], invalid_records: [], limitations: [] },
        })
        .get('/api/integrations/intervals/config')
        .times(4)
        .reply(200, { connected: false });
      const coaching = await client.callTool({
        name: 'get_coaching_context',
        arguments: { date: '2026-03-15', timezone: 'Europe/Berlin' },
      });
      expect(coaching.isError).not.toBe(true);
      expect(coaching.structuredContent).toMatchObject({
        schema_version: '1.0',
        reference: { date: '2026-03-15', timezone: 'Europe/Berlin' },
        data_quality: { unavailable_sources: expect.any(Array) },
      });
      expect(coaching.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'text',
            text: expect.stringContaining('"schema_version":"1.0"'),
          }),
        ]),
      );
      expect(db.db.prepare('SELECT * FROM records ORDER BY namespace,id').all()).toEqual(
        stateBefore,
      );
      coachingReads.done();

      const workoutSave = nock(config.METRICCORE_BASE_URL, {
        reqheaders: { authorization: 'Bearer ' + upstreamAccess },
      })
        .put(/\/api\/planner\/workouts\/[^/]+/)
        .reply(200, (request: Request) => ({
          workout_id: new URL(request.url).pathname.split('/').pop(),
        }));
      const freeRide = await client.callTool({
        name: 'workout_build',
        arguments: { name: 'Free', steps: [{ type: 'free', sec: 60 }] },
      });
      expect(freeRide.structuredContent).toMatchObject({ duration_sec: 60, IF: null, TSS: null });
      expect(JSON.stringify(freeRide.content)).toContain('IF=null');
      expect(JSON.stringify(freeRide.content)).toContain('TSS=null');
      workoutSave.done();

      const plan = JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8')) as {
        date: string;
      };
      const proposalReads = nock(config.METRICCORE_BASE_URL, {
        reqheaders: { authorization: 'Bearer ' + upstreamAccess },
      })
        .get(`/api/daily-plans/${plan.date}`)
        .reply(200, { plan: null, revision: 0 })
        .get('/api/actuals')
        .query(true)
        .reply(200, { items: [], pagination: { hasMore: false, nextOffset: null } });
      const proposal = await client.callTool({
        name: 'propose_daily_plan',
        arguments: { plan, revision: 0, reason: 'Test' },
      });
      expect(proposal.structuredContent).toMatchObject({
        proposal: plan,
        current: { plan: null, revision: 0 },
        comparable: null,
      });
      expect(JSON.stringify(proposal.content)).toContain('Nichts gespeichert');
      proposalReads.done();
      const interviewReads = nock(config.METRICCORE_BASE_URL, {
        reqheaders: { authorization: 'Bearer ' + upstreamAccess },
      })
        .get('/api/training/masterplan')
        .query(true)
        .reply(200, {
          plan_id: 'p1',
          version: 1,
          label: 'Template',
          created_at: '2026-03-01',
          markdown:
            '```json metriccore:meta\n{"template":true}\n```\n\n```json metriccore:goals\n{}\n```\n\n```json metriccore:training\n{"macrocycle":[]}\n```',
        })
        .get('/api/planner/ftp')
        .reply(200, { reference_ftp: null, working_ftp: null })
        .get('/api/integrations/intervals/config')
        .twice()
        .reply(200, { connected: false })
        .get('/api/actuals')
        .query(true)
        .reply(200, { items: [], pagination: { hasMore: false, nextOffset: null } });
      const interview = await client.callTool({ name: 'start_planning_interview', arguments: {} });
      expect(interview.isError).not.toBe(true);
      expect(interview.structuredContent).toMatchObject({
        mode: 'initial',
        known: { masterplan: { template: true } },
      });
      expect(JSON.stringify(interview.content)).toContain('missing');
      interviewReads.done();
      const rule =
        'Each gym.targets entry must describe one set type. Split top and backoff sets or different set schemes into separate entries.';
      const rejectedPlan = nock(config.METRICCORE_BASE_URL, {
        reqheaders: { authorization: 'Bearer ' + upstreamAccess },
      })
        .get('/api/v2/sessions/capabilities')
        .reply(200, {
          versions: ['DAY_PLAN v2'],
          import_idempotency: true,
          cutover_date: null,
          default_format: 'v1',
        })
        .get('/api/v2/sessions/timeline')
        .query({
          kind: 'plan',
          from: plan.date,
          to: plan.date,
          limit: '2',
          offset: '0',
        })
        .reply(200, {
          kind: 'plan',
          items: [
            {
              source: 'legacy',
              date: plan.date,
              legacy_id: null,
              revision: 5,
              data: plan,
            },
          ],
          pagination: { limit: 2, offset: 0, total: 1, hasMore: false, nextOffset: null },
        })
        .put('/api/daily-plans/' + plan.date)
        .reply(400, { error: rule });
      const missingRevision = await client.callTool({
        name: 'save_daily_plan',
        arguments: { plan },
      });
      expect(missingRevision.isError).toBe(true);
      expect(JSON.stringify(missingRevision)).toContain('revision');
      expect(JSON.stringify(missingRevision)).toContain('required');
      expect(JSON.stringify(missingRevision)).toContain('0');
      const planResult = await client.callTool({
        name: 'save_daily_plan',
        arguments: { plan, revision: 1 },
      });
      expect(planResult.isError).toBe(true);
      expect(planResult.structuredContent).toEqual({ error: rule });
      rejectedPlan.done();

      const targetOperations = [{ op: 'update', index: 0, changes: { load: '75 kg' } }];
      const targetPlan = dailyPlan.parse(plan);
      targetPlan.gym.targets[0]!.load = '75 kg';
      const targetWrite = nock(config.METRICCORE_BASE_URL, {
        reqheaders: { authorization: 'Bearer ' + upstreamAccess },
      })
        .get('/api/v2/sessions/capabilities')
        .reply(200, {
          versions: ['DAY_PLAN v2'],
          import_idempotency: true,
          cutover_date: null,
          default_format: 'v1',
        })
        .get('/api/v2/sessions/timeline')
        .query({
          kind: 'plan',
          from: plan.date,
          to: plan.date,
          limit: '2',
          offset: '0',
        })
        .reply(200, {
          kind: 'plan',
          items: [
            {
              source: 'legacy',
              date: plan.date,
              legacy_id: null,
              revision: 5,
              data: plan,
            },
          ],
          pagination: { limit: 2, offset: 0, total: 1, hasMore: false, nextOffset: null },
        })
        .put(
          '/api/daily-plans/' + plan.date,
          (body: unknown) =>
            JSON.stringify(body) === JSON.stringify({ plan: targetPlan, targetOperations }),
        )
        .matchHeader('if-match', '5')
        .reply(200, { plan: targetPlan, revision: 6 });
      const targetResult = await client.callTool({
        name: 'save_daily_plan',
        arguments: { plan: targetPlan, revision: 5, targetOperations },
      });
      expect(targetResult.isError).not.toBe(true);
      expect(targetResult.structuredContent).toMatchObject({ plan: targetPlan, revision: 6 });
      targetWrite.done();

      const destination = '2026-12-21';
      const newDate = '2026-12-22';
      const moved = { ...plan, date: destination, status: 'updated' };
      const dailyCalls = nock(config.METRICCORE_BASE_URL, {
        reqheaders: { authorization: 'Bearer ' + upstreamAccess },
      })
        .get('/api/v2/sessions/capabilities')
        .times(3)
        .reply(200, {
          versions: ['DAY_PLAN v2'],
          import_idempotency: true,
          cutover_date: null,
          default_format: 'v1',
        })
        .get('/api/v2/sessions/timeline')
        .query({
          kind: 'plan',
          from: plan.date,
          to: plan.date,
          limit: '2',
          offset: '0',
        })
        .times(2)
        .reply(200, {
          kind: 'plan',
          items: [
            {
              source: 'legacy',
              date: plan.date,
              legacy_id: null,
              revision: 6,
              data: plan,
            },
          ],
          pagination: { limit: 2, offset: 0, total: 1, hasMore: false, nextOffset: null },
        })
        .get('/api/v2/sessions/timeline')
        .query({
          kind: 'plan',
          from: newDate,
          to: newDate,
          limit: '2',
          offset: '0',
        })
        .reply(200, {
          kind: 'plan',
          items: [],
          pagination: { limit: 2, offset: 0, total: 0, hasMore: false, nextOffset: null },
        })
        .get('/api/daily-plans/' + plan.date)
        .reply(200, { plan, revision: 5 })
        .get('/api/daily-plans/' + destination)
        .reply(200, { plan: null, revision: 0 })
        .get('/api/daily-plans?from=' + plan.date + '&to=' + destination)
        .reply(200, { items: [plan], revisions: { [plan.date]: 5 } })
        .put('/api/daily-plans/' + plan.date, plan)
        .matchHeader('if-match', '5')
        .reply(200, { plan, revision: 6 })
        .put('/api/daily-plans/' + plan.date, plan)
        .matchHeader('if-match', '5')
        .reply(409, { error: 'conflict' })
        .put('/api/daily-plans/' + newDate, { ...plan, date: newDate })
        .matchHeader('if-match', '0')
        .reply(200, { plan: { ...plan, date: newDate }, revision: 8 })
        .post('/api/daily-plans/' + plan.date + '/move', {
          destination,
          targetRevision: 0,
          swap: false,
        })
        .matchHeader('if-match', '6')
        .reply(200, { plan: moved, revision: 7, swappedPlan: null, swappedRevision: null })
        .post('/api/daily-plans/' + plan.date + '/move', {
          destination,
          targetRevision: 0,
          swap: false,
        })
        .matchHeader('if-match', '6')
        .reply(409, { error: 'destination occupied' })
        .post('/api/daily-plans/' + plan.date + '/move', {
          destination,
          targetRevision: 9,
          swap: true,
        })
        .matchHeader('if-match', '6')
        .reply(200, {
          plan: moved,
          revision: 10,
          swappedPlan: { ...plan, status: 'updated' },
          swappedRevision: 11,
        });
      expect(
        (await client.callTool({ name: 'get_daily_plan', arguments: { date: plan.date } }))
          .structuredContent,
      ).toMatchObject({ plan, revision: 5 });
      expect(
        (await client.callTool({ name: 'get_daily_plan', arguments: { date: destination } }))
          .structuredContent,
      ).toMatchObject({ plan: null, revision: 0 });
      expect(
        (
          await client.callTool({
            name: 'list_daily_plans',
            arguments: { from: plan.date, to: destination },
          })
        ).structuredContent,
      ).toMatchObject({ items: [plan], revisions: { [plan.date]: 5 } });
      expect(
        (await client.callTool({ name: 'save_daily_plan', arguments: { plan, revision: 5 } }))
          .structuredContent,
      ).toMatchObject({ plan, revision: 6 });
      const stale = await client.callTool({
        name: 'save_daily_plan',
        arguments: { plan, revision: 5 },
      });
      expect(stale.isError).toBe(true);
      expect(JSON.stringify(stale)).toContain('show the differences');
      const newPlan = { ...plan, date: newDate };
      expect(
        (
          await client.callTool({
            name: 'save_daily_plan',
            arguments: { plan: newPlan, revision: 0 },
          })
        ).structuredContent,
      ).toMatchObject({ plan: newPlan, revision: 8 });
      const args = { date: plan.date, destination, revision: 6, targetRevision: 0, swap: false };
      const movedResult = await client.callTool({ name: 'move_daily_plan', arguments: args });
      expect(movedResult.structuredContent).toMatchObject({
        plan: moved,
        revision: 7,
        swappedPlan: null,
        warning: expect.stringContaining('Intervals.icu or Zwift'),
      });
      expect(JSON.stringify(movedResult.content)).toContain('Intervals.icu or Zwift');
      const moveConflict = await client.callTool({ name: 'move_daily_plan', arguments: args });
      expect(moveConflict.isError).toBe(true);
      expect(JSON.stringify(moveConflict)).toContain('show the differences');
      const missingSwap = await client.callTool({
        name: 'move_daily_plan',
        arguments: { date: plan.date, destination, revision: 6, targetRevision: 0 },
      });
      expect(missingSwap.isError).toBe(true);
      const swap = await client.callTool({
        name: 'move_daily_plan',
        arguments: { ...args, targetRevision: 9, swap: true },
      });
      expect(swap.structuredContent).toMatchObject({
        plan: moved,
        revision: 10,
        swappedPlan: { ...plan, status: 'updated' },
        swappedRevision: 11,
      });
      dailyCalls.done();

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
            { stage: 'tools/list', status: 200, hasAuthorization: true, toolCount: tools.length },
            'Connector handshake',
          ],
          [{ stage: 'mcp', status: 401, hasAuthorization: false }, 'Connector handshake'],
        ]),
      );
      expect(JSON.stringify(handshake.mock.calls)).not.toContain(tokens.access_token);
      expect(JSON.stringify(handshake.mock.calls)).not.toContain(upstreamAccess);
      expect(JSON.stringify(handshake.mock.calls)).not.toContain('private-athlete-id');
      expect(JSON.stringify(handshake.mock.calls)).not.toContain('oidc-refresh-secret');
      handshake.mockRestore();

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
