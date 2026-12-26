import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  timingSafeEqual,
} from 'node:crypto';
import type { Express, RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import { redirects, type Config } from '../config.js';
import { hash, random, type Store } from '../store/db.js';
import { allowed, cimd } from './cimd.js';
import type { Logger } from 'pino';
import { OIDC, type Identity } from './oidc.js';

declare module 'express-serve-static-core' {
  interface Request {
    user?: Identity;
  }
}
const client = z.string().min(1).max(2048);
const request = z.object({
  client_id: client,
  redirect_uri: z.url(),
  response_type: z.literal('code'),
  scope: z.literal('mcp').optional(),
  resource: z.url(),
  state: z.string().max(4096).optional(),
  code_challenge_method: z.literal('S256'),
  code_challenge: z.string().regex(/^[\w-]{43}$/),
});
type Grant = { user: Identity; client_id: string; family: string };
type Authorization = z.infer<typeof request>;
type Pending = { auth: Authorization; verifier: string; browser: string; nonce: string };
const lifetime = 30 * 86400;
export const pkce = (verifier: string, challenge: string) =>
  /^[a-zA-Z0-9._~-]{43,128}$/.test(verifier) && hash(verifier) === challenge;

export function oauth(
  app: Express,
  c: Config,
  store: Store,
  provider: OIDC,
  logger: Logger,
): RequestHandler {
  const base = c.PUBLIC_BASE_URL,
    resource = base + '/mcp';
  const metadata = base + '/.well-known/oauth-protected-resource';
  const { signing, verification, alg } = signingKeys(c, store);
  const staticClient = (id: string) => c.STATIC_CLIENTS.find((x) => x.client_id === id);
  const limit = (max: number) =>
    rateLimit({ windowMs: 60000, limit: max, standardHeaders: true, legacyHeaders: false });
  app.get(
    ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'],
    (_req, res) =>
      res.json({
        resource,
        authorization_servers: [base],
        scopes_supported: ['mcp'],
        bearer_methods_supported: ['header'],
      }),
  );
  app.get(
    ['oauth-authorization-server', 'openid-configuration'].flatMap((name) => [
      '/.well-known/' + name,
      '/.well-known/' + name + '/mcp',
      '/mcp/.well-known/' + name,
    ]),
    (_req, res) =>
      res.json({
        issuer: base,
        authorization_endpoint: base + '/authorize',
        token_endpoint: base + '/token',
        registration_endpoint: base + '/register',
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
        scopes_supported: ['mcp'],
      }),
  );
  app.post('/register', limit(10), (req, res) => {
    const suppliedUris = z.array(z.string()).min(1).max(20).safeParse(req.body?.redirect_uris);
    if (suppliedUris.success) {
      for (const uri of suppliedUris.data) {
        let host: string;
        try {
          host = new URL(uri).hostname.slice(0, 253) || '(unavailable)';
        } catch {
          logger.warn(
            { reason: 'malformed_redirect_uri', host: '(unavailable)' },
            'Registration rejected',
          );
          return res.status(400).json({
            error: 'invalid_redirect_uri',
            error_description: 'The redirect URI is invalid or not allowed.',
          });
        }
        if (!allowed(uri, c)) {
          logger.warn({ reason: 'redirect_uri_not_allowed', host }, 'Registration rejected');
          return res.status(400).json({
            error: 'invalid_redirect_uri',
            error_description: 'The redirect URI is invalid or not allowed.',
          });
        }
      }
    }
    const parsed = z
      .object({
        redirect_uris: redirects,
        token_endpoint_auth_method: z
          .enum(['none', 'client_secret_basic', 'client_secret_post', 'client_secret_jwt'])
          .optional(),
        grant_types: z.array(z.enum(['authorization_code', 'refresh_token'])).optional(),
        response_types: z.array(z.literal('code')).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      logger.warn({ reason: 'invalid_client_metadata' }, 'Registration rejected');
      return res.status(400).json({ error: 'invalid_client_metadata' });
    }
    const id = random();
    store.put('clients', id, parsed.data.redirect_uris);
    res.status(201).json({ ...parsed.data, client_id: id, token_endpoint_auth_method: 'none' });
  });
  app.get('/authorize', limit(30), async (req, res) => {
    let reason = 'invalid_request';
    try {
      const parsed = request.safeParse(req.query);
      if (!parsed.success) {
        const fields = new Set(parsed.error.issues.map((issue) => issue.path[0]));
        if (fields.has('redirect_uri')) reason = 'invalid_redirect_uri';
        else if (fields.has('resource')) reason = 'invalid_resource';
        else if (fields.has('client_id')) reason = 'invalid_client';
        else if (fields.has('code_challenge') || fields.has('code_challenge_method'))
          reason = 'invalid_pkce';
        throw Error();
      }
      const auth = parsed.data;
      const { client_id: id, redirect_uri: uri } = auth;
      reason = 'invalid_resource';
      if (auth.resource !== resource) throw Error();
      reason = 'invalid_redirect_uri';
      if (!allowed(uri, c)) throw Error();
      reason = 'invalid_client';
      const uris =
        staticClient(id)?.redirect_uris ??
        (id.startsWith('https://') ? await cimd(id, store, c) : store.get<string[]>('clients', id));
      if (!uris) throw Error();
      reason = 'redirect_uri_not_registered';
      if (!uris.includes(uri)) throw Error();
      const state = random(),
        verifier = random(),
        nonce = random(),
        browser = random();
      store.put('pending', hash(state), { auth, verifier, nonce, browser: hash(browser) }, 600);
      res.cookie('__Host-oauth-' + state, browser, {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: '/',
        maxAge: 600000,
      });
      reason = 'provider_authorization';
      res.redirect(
        await provider.authorizationUrl({
          state,
          nonce,
          challenge: hash(verifier),
        }),
      );
    } catch {
      logger.warn({ reason }, 'Authorization request rejected');
      res.status(400).json({ error: 'invalid_request' });
    }
  });
  const callback: RequestHandler = async (req, res) => {
    let stage = req.query.error ? 'provider_denied' : 'callback_parameters';
    try {
      const { state, code } = z
        .object({ state: z.string().regex(/^[\w-]{43}$/), code: z.string().min(1) })
        .parse(req.query);
      stage = 'invalid_or_expired_state';
      const pending = store.get<Pending>('pending', hash(state), true);
      const name = '__Host-oauth-' + state;
      const cookie = req.headers.cookie
        ?.split(/;\s*/)
        .find((x) => x.startsWith(name + '='))
        ?.slice(name.length + 1);
      if (!pending) throw Error();
      stage = 'browser_cookie';
      if (!cookie || hash(cookie) !== pending.browser) throw Error();
      res.clearCookie(name, { secure: true, path: '/' });
      const { auth, verifier, nonce } = pending;
      stage = 'provider_exchange';
      const user = await provider.exchange(
        {
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          redirect_uri: provider.callback,
        },
        nonce,
      );
      stage = 'issue_code';
      const ticket = random();
      store.put('codes', hash(ticket), { auth, user }, 60);
      const redirect = new URL(auth.redirect_uri);
      redirect.searchParams.set('code', ticket);
      redirect.searchParams.set('iss', base);
      if (auth.state !== undefined) redirect.searchParams.set('state', auth.state);
      res.redirect(redirect.href);
    } catch {
      // Only fixed reason codes may cross the logging boundary.
      logger.warn({ reason: stage }, 'OIDC callback rejected');
      res.status(403).json({ error: 'access_denied' });
    }
  };
  app.get(new URL(provider.callback).pathname, callback);
  const rotate = store.db.transaction(
    (id: string, input: Record<string, string>): Grant | undefined => {
      let grant: Grant;
      if (input.grant_type === 'authorization_code') {
        const entry = store.get<{ auth: Authorization; user: Identity }>(
          'codes',
          hash(input.code ?? ''),
          true,
        );
        if (
          !entry ||
          entry.auth.client_id !== id ||
          entry.auth.redirect_uri !== input.redirect_uri ||
          entry.auth.resource !== resource ||
          !pkce(input.code_verifier ?? '', entry.auth.code_challenge)
        )
          return;
        grant = { user: entry.user, client_id: id, family: random() };
      } else if (input.grant_type === 'refresh_token') {
        const token = hash(input.refresh_token ?? '');
        const old = store.get<Grant>('refresh', token);
        if (!old || old.client_id !== id) return;
        if (store.get('active', old.family) !== token) {
          store.get('active', old.family, true);
          return;
        }
        grant = old;
      } else return;
      if (c.AUTH_PROVIDER === 'google' && !c.ALLOWED_EMAILS?.includes(grant.user.email ?? ''))
        return;
      return grant;
    },
  );
  app.post('/token', limit(60), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const parsed = z.record(z.string(), z.string()).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_request' });
    const input = parsed.data,
      id = input.client_id;
    if (!id) return res.status(400).json({ error: 'invalid_client' });
    const fixed = staticClient(id);
    if (
      fixed
        ? !timingSafeEqual(
            Buffer.from(hash(fixed.client_secret)),
            Buffer.from(hash(input.client_secret ?? '')),
          )
        : !!input.client_secret
    )
      return res.status(401).json({ error: 'invalid_client' });
    if (input.resource !== undefined && input.resource !== resource)
      return res.status(400).json({ error: 'invalid_target' });
    if (input.scope !== undefined && input.scope !== 'mcp')
      return res.status(400).json({ error: 'invalid_scope' });
    const refresh = random();
    const grant = store.db.transaction(() => {
      const g = rotate(id, input);
      if (g) {
        store.put('refresh', hash(refresh), g, lifetime);
        store.put('active', g.family, hash(refresh), lifetime);
      }
      return g;
    })();
    if (!grant) return res.status(400).json({ error: 'invalid_grant' });
    const access = await new SignJWT({
      ...grant.user,
      scope: 'mcp',
      client_id: id,
      sid: grant.family,
    })
      .setProtectedHeader({ alg, typ: 'at+jwt' })
      .setIssuer(base)
      .setAudience(resource)
      .setIssuedAt()
      .setExpirationTime('1h')
      .setJti(random())
      .sign(signing);
    res.json({
      access_token: access,
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'mcp',
      refresh_token: refresh,
    });
  });
  return async (req, res, next) => {
    try {
      const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
      if (!token) throw Error();
      const { payload } = await jwtVerify(token, verification, {
        issuer: base,
        audience: resource,
        algorithms: [alg],
        typ: 'at+jwt',
        requiredClaims: ['exp'],
      });
      const { sub, issuer, providerSub, email, sid } = z
        .object({
          sub: z.string(),
          issuer: z.url(),
          providerSub: z.string().min(1),
          email: z.email().optional(),
          scope: z.literal('mcp'),
          sid: z.string(),
        })
        .parse(payload);
      if (
        sub !== Buffer.from(issuer + '\0' + providerSub).toString('base64url') ||
        (c.AUTH_PROVIDER === 'google' && !c.ALLOWED_EMAILS?.includes(email ?? '')) ||
        !store.get('active', sid)
      )
        throw Error();
      req.user = { sub, issuer, providerSub, ...(email && { email }) };
    } catch {
      return res
        .set('WWW-Authenticate', 'Bearer resource_metadata="' + metadata + '"')
        .status(401)
        .json({ error: 'invalid_token' });
    }
    next();
  };
}

function signingKeys(c: Config, store: Store) {
  if (c.JWT_SIGNING_KEY) {
    const key = Buffer.from(c.JWT_SIGNING_KEY, 'base64');
    return { signing: key, verification: key, alg: 'HS256' };
  }
  let saved = store.get<string>('system', 'signing-key');
  if (!saved) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    saved = store.seal(
      'signing-key',
      privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    );
    store.put('system', 'signing-key', saved);
  }
  const signing = createPrivateKey(store.open('signing-key', saved));
  return { signing, verification: createPublicKey(signing), alg: 'ES256' };
}
