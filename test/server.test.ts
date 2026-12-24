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

it.each(['DCR', 'CIMD'])(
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
      expect(tools.find((t) => t.name === 'save_daily_plan')?.description).toContain(
        'split top and backoff',
      );
      expect(tools.find((t) => t.name === 'coach_dashboard')).toBeDefined();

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

      const plan = JSON.parse(readFileSync('test/fixtures/day-plan.json', 'utf8')) as {
        date: string;
      };
      const rule =
        'Each gym.targets entry must describe one set type. Split top and backoff sets or different set schemes into separate entries.';
      const rejectedPlan = nock(config.METRICCORE_BASE_URL, {
        reqheaders: { authorization: 'Bearer ' + upstreamAccess },
      })
        .put('/api/daily-plans/' + plan.date)
        .reply(400, { error: rule });
      const planResult = await client.callTool({ name: 'save_daily_plan', arguments: { plan } });
      expect(planResult.isError).toBe(true);
      expect(planResult.structuredContent).toEqual({ error: rule });
      rejectedPlan.done();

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
