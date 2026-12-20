import { it, expect, vi } from 'vitest';
import nock from 'nock';
import { generateKeyPair, SignJWT, createLocalJWKSet, exportJWK } from 'jose';
import { Google } from '../src/auth/google.js';
import { pkce } from '../src/auth/oauth.js';
import { cimd, allowed, metadata, publicIP } from '../src/auth/cimd.js';
import { Store, hash, now, random } from '../src/store/db.js';
import { config } from './config.js';

it('requires valid S256 and exact callback hosts', () => {
  const v = random();
  expect(pkce(v, hash(v))).toBe(true);
  expect(pkce(v, v)).toBe(false);
  expect(pkce('short', hash('short'))).toBe(false);
  expect(allowed('https://claude.ai/api/mcp/auth_callback', config)).toBe(true);
  for (const uri of [
    'https://claude.ai.attacker.test',
    'https://claude.ai@evil.test',
    'http://chatgpt.com',
    'https://chatgpt.com/#x',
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
    await expect(cimd(id, store)).rejects.toThrow();
  const id = 'https://example.org/doc';
  const data = { client_id: id, redirect_uris: ['https://claude.ai/callback'] };
  expect(metadata(id, data)).toEqual(data.redirect_uris);
  expect(() => metadata(id + '2', data)).toThrow();
  expect(() => metadata(id, { client_id: id })).toThrow();
  store.db.close();
});
it('verifies, caches, renews and encrypts Google credentials', async () => {
  const store = new Store(config);
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const google = new Google(
    config,
    store,
    createLocalJWKSet({ keys: [await exportJWK(publicKey)] }),
  );
  const token = (exp: number, email = 'test@example.org') =>
    new SignJWT({ email, email_verified: true })
      .setSubject('1')
      .setAudience(config.GOOGLE_CLIENT_ID)
      .setIssuer('https://accounts.google.com')
      .setExpirationTime(exp)
      .setProtectedHeader({ alg: 'RS256' })
      .sign(privateKey);
  const api = nock('https://oauth2.googleapis.com');
  api.post('/token').reply(200, {
    refresh_token: 'private-refresh',
    id_token: await token(now() + 3600, 'other@example.org'),
  });
  await expect(google.exchange({})).rejects.toMatchObject({ reason: 'email_not_allowed' });
  expect(store.get('google', '1')).toBeUndefined();
  const first = await token(now() + 3600),
    second = await token(now() + 7200);
  api.post('/token').reply(200, { refresh_token: 'private-refresh', id_token: first });
  await google.exchange({});
  expect(store.get<string>('google', '1')).not.toContain('private-refresh');
  expect(await google.getMetricCoreIdToken('1')).toBe(first);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() + 3601000);
    api.post('/token', /refresh_token=private-refresh/).reply(200, { id_token: second });
    expect(await google.getMetricCoreIdToken('1')).toBe(second);
    vi.setSystemTime(Date.now() + 3600000);
    api.post('/token').reply(400, { error: 'invalid_grant' });
    await expect(google.getMetricCoreIdToken('1')).rejects.toThrow('Reconnect');
  } finally {
    vi.useRealTimers();
    store.db.close();
  }
});
