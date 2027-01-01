import { it, expect, vi } from 'vitest';
import nock from 'nock';
import { generateKeyPair, SignJWT, createLocalJWKSet, exportJWK } from 'jose';
import { OIDC } from '../src/auth/oidc.js';
import { pkce } from '../src/auth/oauth.js';
import { cimd, allowed, metadata, publicIP } from '../src/auth/cimd.js';
import { configuration } from '../src/config.js';
import { Store, hash, now, random } from '../src/store/db.js';
import { config } from './config.js';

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
const scope = ['groups', ...config.METRICCORE_SCOPES].join(' ');
const resource = config.METRICCORE_RESOURCE_URI ?? config.METRICCORE_BASE_URL + '/api';

it('allows OIDC configuration without an email allowlist but retains it for Google', () => {
  const shared = {
    PUBLIC_BASE_URL: config.PUBLIC_BASE_URL,
    DB_PATH: ':memory:',
    TOKEN_ENC_KEY: Buffer.alloc(32, 1).toString('base64'),
  };
  expect(
    configuration.safeParse({
      ...shared,
      AUTH_PROVIDER: 'oidc',
      OIDC_ISSUER: config.OIDC_ISSUER,
      OIDC_CLIENT_ID: config.OIDC_CLIENT_ID,
      OIDC_CLIENT_SECRET: config.OIDC_CLIENT_SECRET,
      ALLOWED_EMAILS: '',
    }).success,
  ).toBe(true);
  expect(
    configuration.safeParse({
      ...shared,
      AUTH_PROVIDER: 'google',
      GOOGLE_CLIENT_ID: 'legacy-client',
      GOOGLE_CLIENT_SECRET: 'legacy-secret',
      ALLOWED_EMAILS: '',
    }).success,
  ).toBe(false);
});

it('requires valid S256 and exact callback hosts', () => {
  const v = random();
  expect(pkce(v, hash(v))).toBe(true);
  expect(pkce(v, v)).toBe(false);
  expect(pkce('short', hash('short'))).toBe(false);
  expect(allowed('https://claude.ai/api/mcp/auth_callback', config)).toBe(true);
  expect(allowed('https://chatgpt.com/connector_platform_oauth_redirect', config)).toBe(true);
  expect(allowed('https://grok.com/connectors-oauth-exchange-code/', config)).toBe(true);
  for (const uri of [
    'https://claude.ai.attacker.test',
    'https://claude.ai@evil.test',
    'http://chatgpt.com',
    'https://chatgpt.com/#x',
    'https://grok.com.evil.test/connectors-oauth-exchange-code/',
    'https://sub.grok.com/connectors-oauth-exchange-code/',
    'http://grok.com/connectors-oauth-exchange-code/',
  ])
    expect(allowed(uri, config)).toBe(false);
});

it('blocks non-public CIMD addresses and mismatched metadata', async () => {
  const store = new Store(config);
  for (const ip of [
    '127.0.0.1',
    '10.0.0.1',
    '169.254.169.254',
    '192.168.1.1',
    '::1',
    '::ffff:7f00:1',
    'fc00::1',
    'fe80::1',
  ])
    expect(publicIP(ip)).toBe(false);
  expect(publicIP('8.8.8.8')).toBe(true);
  for (const id of [
    'http://example.org/doc',
    'https://127.1/doc',
    'https://[::1]/doc',
    'https://localhost/doc',
  ])
    await expect(
      cimd(id, store, {
        ...config,
        ALLOWED_REDIRECT_HOSTS: ['example.org', '127.0.0.1', '[::1]', 'localhost'],
      }),
    ).rejects.toThrow();
  const id = 'https://example.org/doc';
  const data = { client_id: id, redirect_uris: ['https://claude.ai/callback'] };
  expect(metadata(id, data)).toEqual(data.redirect_uris);
  expect(() => metadata(id + '2', data)).toThrow();
  expect(() => metadata(id, { client_id: id })).toThrow();
  store.db.close();
});

it('rejects disallowed CIMD hosts before fetching or using cached metadata', async () => {
  const store = new Store(config);
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'));
  const id = 'https://metadata.example.org/client.json';
  const redirectUris = ['https://claude.ai/callback'];
  try {
    await expect(cimd(id, store, config)).rejects.toThrow();
    store.put('cimd', id, redirectUris, 300);
    await expect(cimd(id, store, config)).rejects.toThrow();
    await expect(
      cimd(id, store, {
        ...config,
        ALLOWED_REDIRECT_HOSTS: [...config.ALLOWED_REDIRECT_HOSTS, 'metadata.example.org'],
      }),
    ).resolves.toEqual(redirectUris);
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
    store.db.close();
  }
});

it('fetches CIMD only from the configured origin while preserving its path and query', async () => {
  const store = new Store(config);
  const id = 'https://chatgpt.com//other.example/client%20metadata?client=one';
  const redirectUris = ['https://chatgpt.com/callback'];
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ client_id: id, redirect_uris: redirectUris }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
  try {
    await expect(cimd(id, store, config)).resolves.toEqual(redirectUris);
    const [target, options] = fetchSpy.mock.calls[0]!;
    expect(target).toBeInstanceOf(URL);
    expect(String(target)).toBe(id);
    expect(new URL(String(target)).hostname).toBe('chatgpt.com');
    expect(options).toMatchObject({ redirect: 'error', headers: { accept: 'application/json' } });
    expect(options).toHaveProperty('dispatcher');
    await expect(cimd(id, store, config)).resolves.toEqual(redirectUris);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  } finally {
    fetchSpy.mockRestore();
    store.db.close();
  }
});

it('rejects CIMD credentials, alternate ports, fragments and hostname tricks before fetching', async () => {
  const store = new Store(config);
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'));
  try {
    for (const id of [
      'https://chatgpt.com.evil.example/client.json',
      'https://chatgpt.com@evil.example/client.json',
      'https://user@chatgpt.com/client.json',
      'https://chatgpt.com:8443/client.json',
      'https://chatgpt.com/client.json#fragment',
      'https://chatgpt.com/',
    ])
      await expect(cimd(id, store, config)).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
    store.db.close();
  }
});

it('rejects mismatched issuers, insecure endpoints, and providers without S256 PKCE', async () => {
  const cases = [
    { issuer: 'https://other.example.org' },
    { authorization_endpoint: 'http://id.example.org/authorize' },
    { code_challenge_methods_supported: ['plain'] },
  ];
  for (const [index, change] of cases.entries()) {
    const issuer = `https://id${index}.example.org`;
    const store = new Store(config);
    const oidc = new OIDC({ ...config, OIDC_ISSUER: issuer }, store);
    nock(issuer)
      .get('/.well-known/openid-configuration')
      .reply(200, {
        ...discovery,
        issuer,
        authorization_endpoint: issuer + '/authorize',
        token_endpoint: issuer + '/token',
        jwks_uri: issuer + '/jwks',
        ...change,
      });
    await expect(
      oidc.authorizationUrl({ state: random(), nonce: random(), challenge: hash(random()) }),
    ).rejects.toThrow();
    store.db.close();
  }
});

it('validates OIDC state nonce, issuer, audience and scopes; requests MetricCore resource access', async () => {
  const store = new Store(config);
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const oidc = new OIDC(config, store, createLocalJWKSet({ keys: [await exportJWK(publicKey)] }));
  nock(config.OIDC_ISSUER!).get('/.well-known/openid-configuration').reply(200, discovery);
  const nonce = random();
  const authorization = new URL(
    await oidc.authorizationUrl({ state: random(), nonce, challenge: hash(random()) }),
  );
  expect(authorization.origin + authorization.pathname).toBe(discovery.authorization_endpoint);
  expect(authorization.searchParams.get('resource')).toBe(resource);
  expect(authorization.searchParams.get('scope')?.split(' ')).toEqual(
    expect.arrayContaining(['openid', 'offline_access', 'groups', ...config.METRICCORE_SCOPES]),
  );
  expect(authorization.searchParams.get('scope')?.split(' ')).not.toContain('health:read');
  const idToken = (
    email?: string,
    tokenNonce = nonce,
    audience = config.OIDC_CLIENT_ID!,
    providerSub = 'oidc-subject',
  ) =>
    new SignJWT({ ...(email && { email, email_verified: true }), nonce: tokenNonce })
      .setSubject(providerSub)
      .setAudience(audience)
      .setIssuer(config.OIDC_ISSUER!)
      .setIssuedAt()
      .setExpirationTime(now() + 3600)
      .setProtectedHeader({ alg: 'RS256' })
      .sign(privateKey);
  const endpoint = nock(config.OIDC_ISSUER!)
    .post('/token')
    .reply(200, {
      access_token: 'wrong-nonce-access',
      refresh_token: 'wrong-nonce-refresh',
      id_token: await idToken('test@example.org', 'not-the-nonce'),
      token_type: 'Bearer',
      expires_in: 3600,
      scope,
    })
    .post('/token')
    .reply(200, {
      access_token: 'wrong-audience-access',
      refresh_token: 'wrong-audience-refresh',
      id_token: await idToken('test@example.org', nonce, 'another-client'),
      token_type: 'Bearer',
      expires_in: 3600,
      scope,
    })
    .post('/token')
    .reply(200, {
      access_token: 'metriccore-audience-access',
      refresh_token: 'encrypted-refresh',
      id_token: await idToken(
        'someone@example.org',
        nonce,
        config.OIDC_CLIENT_ID!,
        'other-subject',
      ),
      token_type: 'Bearer',
      expires_in: 3600,
      scope,
    });
  const missingScope = nock(config.OIDC_ISSUER!)
    .post('/token')
    .reply(200, {
      access_token: 'missing-scope-access',
      refresh_token: 'missing-scope-refresh',
      id_token: await idToken(),
      token_type: 'Bearer',
      expires_in: 3600,
    });
  const partialScope = nock(config.OIDC_ISSUER!)
    .post('/token')
    .reply(200, {
      access_token: 'partial-scope-access',
      refresh_token: 'partial-scope-refresh',
      id_token: await idToken(),
      token_type: 'Bearer',
      expires_in: 3600,
      scope: ['groups', ...config.METRICCORE_SCOPES.slice(0, -1)].join(' '),
    });
  const verifier = random();
  const tokenRequest = nock(config.OIDC_ISSUER!)
    .post('/token', (body) => {
      const request = new URLSearchParams(body as string);
      return request.get('code') === 'good' && request.get('resource') === resource;
    })
    .reply(200, {
      access_token: 'metriccore-access-v1',
      refresh_token: 'encrypted-refresh',
      id_token: await idToken(),
      token_type: 'Bearer',
      expires_in: 3600,
      scope,
    });
  await expect(
    oidc.exchange({ grant_type: 'authorization_code', code: 'wrong-nonce' }, nonce),
  ).rejects.toThrow('claims are invalid');
  await expect(
    oidc.exchange({ grant_type: 'authorization_code', code: 'wrong-audience' }, nonce),
  ).rejects.toThrow('ID token verification failed');
  const userWithoutEmail = await oidc.exchange(
    { grant_type: 'authorization_code', code: 'bad' },
    nonce,
  );
  expect(userWithoutEmail.email).toBe('someone@example.org');
  await expect(
    oidc.exchange({ grant_type: 'authorization_code', code: 'missing-scope' }, nonce),
  ).rejects.toThrow('did not grant the required MetricCore scopes');
  await expect(
    oidc.exchange({ grant_type: 'authorization_code', code: 'partial-scope' }, nonce),
  ).rejects.toThrow('did not grant the required MetricCore scopes');
  const user = await oidc.exchange(
    { grant_type: 'authorization_code', code: 'good', code_verifier: verifier },
    nonce,
  );
  expect(user.sub).not.toBe('oidc-subject');
  expect(user.issuer).toBe(config.OIDC_ISSUER);
  expect(user.providerSub).toBe('oidc-subject');
  expect(user.email).toBeUndefined();
  expect(store.get<string>('oidc-refresh', user.sub)).not.toContain('encrypted-refresh');
  expect(store.get('oidc-identity', user.sub)).toMatchObject({
    issuer: config.OIDC_ISSUER,
    providerSub: 'oidc-subject',
  });
  expect(await oidc.getMetricCoreAccessToken(userWithoutEmail.sub)).toBe(
    'metriccore-audience-access',
  );
  expect(await oidc.getMetricCoreAccessToken(user.sub)).toBe('metriccore-access-v1');
  expect(endpoint.isDone()).toBe(true);
  expect(missingScope.isDone()).toBe(true);
  expect(partialScope.isDone()).toBe(true);
  expect(tokenRequest.isDone()).toBe(true);
  expect(store.get('oidc-refresh', user.sub)).toBeDefined();
  store.db.close();
});

it('requests opt-in health:read on authorization and refresh without health:write', async () => {
  const healthConfig = {
    ...config,
    METRICCORE_SCOPES: [...config.METRICCORE_SCOPES, 'health:read'],
  };
  const store = new Store(healthConfig);
  const user = {
    sub: 'synthetic-health-sub',
    issuer: healthConfig.OIDC_ISSUER!,
    providerSub: 'synthetic-provider-sub',
  };
  store.put('oidc-identity', user.sub, user);
  store.put('oidc-refresh', user.sub, store.seal(user.sub, 'synthetic-refresh'));
  const oidc = new OIDC(healthConfig, store);
  nock(healthConfig.OIDC_ISSUER!)
    .get('/.well-known/openid-configuration')
    .reply(200, {
      ...discovery,
      issuer: healthConfig.OIDC_ISSUER,
      authorization_endpoint: healthConfig.OIDC_ISSUER + '/authorize',
      token_endpoint: healthConfig.OIDC_ISSUER + '/token',
      jwks_uri: healthConfig.OIDC_ISSUER + '/jwks',
    });

  try {
    const authorization = new URL(
      await oidc.authorizationUrl({ state: random(), nonce: random(), challenge: hash(random()) }),
    );
    const requestedScopes = authorization.searchParams.get('scope')!.split(' ');
    expect(requestedScopes).toContain('health:read');
    expect(requestedScopes).not.toContain('health:write');

    const refreshRequest = (grantedScope: string) =>
      nock(healthConfig.OIDC_ISSUER!)
        .post('/token', (body) => {
          const values = new URLSearchParams(body as string);
          const scopes = values.get('scope')?.split(/\s+/) ?? [];
          return (
            values.get('grant_type') === 'refresh_token' &&
            values.get('refresh_token') === 'synthetic-refresh' &&
            scopes.includes('health:read') &&
            !scopes.includes('health:write')
          );
        })
        .reply(200, {
          access_token: 'synthetic-health-access',
          refresh_token: 'synthetic-rotated-refresh',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: grantedScope,
        });
    const baseGrantedScope = ['groups', ...healthConfig.METRICCORE_SCOPES]
      .filter((value) => value !== 'health:read')
      .join(' ');
    const deniedHealth = refreshRequest(baseGrantedScope);
    await expect(
      oidc.exchange(
        { grant_type: 'refresh_token', refresh_token: 'synthetic-refresh' },
        undefined,
        user.sub,
      ),
    ).rejects.toThrow('did not grant the required MetricCore scopes');
    expect(deniedHealth.isDone()).toBe(true);
    expect(store.open(user.sub, store.get('oidc-refresh', user.sub)!)).toBe('synthetic-refresh');

    const grantedScope = ['groups', ...healthConfig.METRICCORE_SCOPES].join(' ');
    const allowedHealth = refreshRequest(grantedScope);
    expect(
      await oidc.exchange(
        { grant_type: 'refresh_token', refresh_token: 'synthetic-refresh' },
        undefined,
        user.sub,
      ),
    ).toEqual(user);
    expect(allowedHealth.isDone()).toBe(true);
    expect(store.open(user.sub, store.get('oidc-refresh', user.sub)!)).toBe(
      'synthetic-rotated-refresh',
    );
  } finally {
    store.db.close();
  }
});

it('refreshes only the MetricCore access token and clears expired upstream authorization', async () => {
  const store = new Store(config);
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const oidc = new OIDC(config, store, createLocalJWKSet({ keys: [await exportJWK(publicKey)] }));
  nock(config.OIDC_ISSUER!).get('/.well-known/openid-configuration').reply(200, discovery);
  const nonce = random();
  const idToken = await new SignJWT({
    email: 'test@example.org',
    email_verified: true,
    nonce,
  })
    .setSubject('refresh-subject')
    .setAudience(config.OIDC_CLIENT_ID!)
    .setIssuer(config.OIDC_ISSUER!)
    .setIssuedAt()
    .setExpirationTime(now() + 3600)
    .setProtectedHeader({ alg: 'RS256' })
    .sign(privateKey);
  nock(config.OIDC_ISSUER!).post('/token').reply(200, {
    access_token: 'metriccore-access-v1',
    refresh_token: 'private-refresh',
    id_token: idToken,
    token_type: 'Bearer',
    expires_in: 3600,
    scope,
  });
  const user = await oidc.exchange({ grant_type: 'authorization_code', code: 'code' }, nonce);
  expect(await oidc.getMetricCoreAccessToken(user.sub)).toBe('metriccore-access-v1');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() + 3601000);
    const refreshed = nock(config.OIDC_ISSUER!)
      .post('/token', (body) => {
        const values = new URLSearchParams(body as string);
        const scopes = new Set(values.get('scope')?.split(/\s+/) ?? []);
        return (
          values.get('refresh_token') === 'private-refresh' &&
          values.get('resource') === resource &&
          scopes.has('groups') &&
          config.METRICCORE_SCOPES.every((scope) => scopes.has(scope))
        );
      })
      .reply(200, {
        access_token: 'metriccore-access-v2',
        token_type: 'Bearer',
        expires_in: 3600,
        scope,
      });
    expect(await oidc.getMetricCoreAccessToken(user.sub)).toBe('metriccore-access-v2');
    expect(refreshed.isDone()).toBe(true);
    vi.setSystemTime(Date.now() + 3601000);
    nock(config.OIDC_ISSUER!).post('/token').reply(400, { error: 'invalid_grant' });
    await expect(oidc.getMetricCoreAccessToken(user.sub)).rejects.toThrow('Reconnect');
    expect(store.get('oidc-refresh', user.sub)).toBeUndefined();
  } finally {
    vi.useRealTimers();
    store.db.close();
  }
});

it('keeps transitional Google sign-in while failing closed for MetricCore API tokens', async () => {
  const store = new Store(config);
  const googleConfig = {
    ...config,
    AUTH_PROVIDER: 'google' as const,
    GOOGLE_CLIENT_ID: 'google-client',
    GOOGLE_CLIENT_SECRET: 'google-secret',
    ALLOWED_EMAILS: ['test@example.org'],
  };
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const google = new OIDC(
    googleConfig,
    store,
    createLocalJWKSet({ keys: [await exportJWK(publicKey)] }),
  );
  nock('https://accounts.google.com')
    .get('/.well-known/openid-configuration')
    .reply(200, {
      issuer: 'https://accounts.google.com',
      authorization_endpoint: 'https://accounts.google.com/authorize',
      token_endpoint: 'https://accounts.google.com/token',
      jwks_uri: 'https://accounts.google.com/jwks',
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      id_token_signing_alg_values_supported: ['RS256'],
    });
  const nonce = random();
  const authorization = new URL(
    await google.authorizationUrl({ state: random(), nonce, challenge: hash(random()) }),
  );
  expect(authorization.searchParams.has('resource')).toBe(false);
  expect(authorization.searchParams.get('redirect_uri')).toBe(
    config.PUBLIC_BASE_URL + '/oauth/google/callback',
  );
  const idToken = await new SignJWT({
    email: 'test@example.org',
    email_verified: true,
    nonce,
  })
    .setSubject('google-subject')
    .setAudience('google-client')
    .setIssuer('https://accounts.google.com')
    .setIssuedAt()
    .setExpirationTime(now() + 3600)
    .setProtectedHeader({ alg: 'RS256' })
    .sign(privateKey);
  nock('https://accounts.google.com').post('/token').reply(200, {
    access_token: 'google-api-access-not-for-metriccore',
    id_token: idToken,
    refresh_token: 'google-refresh',
    token_type: 'Bearer',
    expires_in: 3600,
  });
  const user = await google.exchange({ grant_type: 'authorization_code', code: 'code' }, nonce);
  await expect(google.getMetricCoreAccessToken(user.sub)).rejects.toThrow(
    'MetricCore audience tokens require',
  );
  expect(store.get('oidc-refresh', user.sub)).toBeUndefined();
  store.db.close();
});
