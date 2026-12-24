import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import { metricCoreResource, oidcClient, PublicError, type Config } from '../config.js';
import { now, type Store } from '../store/db.js';

export type Identity = {
  sub: string;
  issuer: string;
  providerSub: string;
  email?: string;
};
const discoverySchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  jwks_uri: z.string(),
  response_types_supported: z.array(z.string()),
  code_challenge_methods_supported: z.array(z.string()).optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  grant_types_supported: z.array(z.string()).optional(),
  userinfo_endpoint: z.string().optional(),
  id_token_signing_alg_values_supported: z.array(z.string()),
});
type Discovery = z.infer<typeof discoverySchema>;
type CachedToken = { token: string; exp: number };
const failure = (reason: string) => new PublicError(reason);
const secureUrl = (value: string) => {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw Error();
  return url.href;
};

export class OIDC {
  private cache = new Map<string, CachedToken>();
  private pending = new Map<string, Promise<string>>();
  private discovery?: Discovery;
  private discoveryPending?: Promise<Discovery>;
  private jwks?: JWTVerifyGetKey;

  constructor(
    private config: Config,
    private store: Store,
    private injectedJwks?: JWTVerifyGetKey,
  ) {}

  get issuer() {
    return this.config.AUTH_PROVIDER === 'google'
      ? 'https://accounts.google.com'
      : this.config.OIDC_ISSUER!;
  }

  get callback() {
    return (
      this.config.PUBLIC_BASE_URL +
      (this.config.AUTH_PROVIDER === 'google' ? '/oauth/google/callback' : '/oauth/callback')
    );
  }

  private async metadata() {
    if (this.discovery) return this.discovery;
    if (this.discoveryPending) return this.discoveryPending;
    const task = (async () => {
      const url = this.issuer.replace(/\/$/, '') + '/.well-known/openid-configuration';
      const response = await fetch(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: { accept: 'application/json' },
      }).catch(() => {
        throw failure('Identity provider discovery failed.');
      });
      if (!response.ok) throw failure('Identity provider discovery failed.');
      const parsed = discoverySchema.safeParse(await response.json().catch(() => undefined));
      if (!parsed.success || parsed.data.issuer !== this.issuer)
        throw failure('Identity provider discovery validation failed.');
      if (
        !parsed.data.response_types_supported.includes('code') ||
        (parsed.data.code_challenge_methods_supported &&
          !parsed.data.code_challenge_methods_supported.includes('S256')) ||
        (parsed.data.grant_types_supported &&
          !['authorization_code', 'refresh_token'].every((grant) =>
            parsed.data.grant_types_supported!.includes(grant),
          ))
      )
        throw failure('Identity provider does not support the required OAuth flow.');
      const authMethods = parsed.data.token_endpoint_auth_methods_supported ?? [
        'client_secret_basic',
      ];
      if (
        !authMethods.includes('client_secret_post') &&
        !authMethods.includes('client_secret_basic')
      )
        throw failure('Identity provider client authentication is unsupported.');
      const algs = parsed.data.id_token_signing_alg_values_supported;
      if (!algs.some((alg) => alg === 'RS256' || alg === 'ES256'))
        throw failure('Identity provider signing algorithm is unsupported.');
      try {
        parsed.data.authorization_endpoint = secureUrl(parsed.data.authorization_endpoint);
        parsed.data.token_endpoint = secureUrl(parsed.data.token_endpoint);
        parsed.data.jwks_uri = secureUrl(parsed.data.jwks_uri);
        if (parsed.data.userinfo_endpoint)
          parsed.data.userinfo_endpoint = secureUrl(parsed.data.userinfo_endpoint);
      } catch {
        throw failure('Identity provider discovery validation failed.');
      }
      this.discovery = parsed.data;
      return parsed.data;
    })().finally(() => {
      this.discoveryPending = undefined;
    });
    this.discoveryPending = task;
    return task;
  }

  async authorizationUrl(input: { state: string; nonce: string; challenge: string }) {
    const metadata = await this.metadata();
    const client = oidcClient(this.config);
    const scope =
      this.config.AUTH_PROVIDER === 'google'
        ? 'openid email profile'
        : ['openid', 'offline_access', 'groups', ...this.config.METRICCORE_SCOPES].join(' ');
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: this.callback,
      scope,
      state: input.state,
      nonce: input.nonce,
      code_challenge: input.challenge,
      code_challenge_method: 'S256',
    });
    if (this.config.AUTH_PROVIDER === 'oidc')
      params.set('resource', metricCoreResource(this.config));
    else {
      params.set('access_type', 'offline');
      params.set('prompt', 'consent');
    }
    const url = new URL(metadata.authorization_endpoint);
    params.forEach((value, key) => url.searchParams.set(key, value));
    return url.href;
  }

  async exchange(
    params: Record<string, string>,
    expectedNonce?: string,
    expectedSub?: string,
  ): Promise<Identity> {
    const metadata = await this.metadata();
    const client = oidcClient(this.config);
    const authMethods = metadata.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
    const usePost = authMethods.includes('client_secret_post');
    const body = new URLSearchParams(params);
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    };
    if (usePost) {
      body.set('client_id', client.id);
      body.set('client_secret', client.secret);
    } else {
      headers.authorization =
        'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64');
    }
    if (this.config.AUTH_PROVIDER === 'oidc') {
      body.set('resource', metricCoreResource(this.config));
      if (params.grant_type === 'refresh_token')
        body.set(
          'scope',
          ['openid', 'offline_access', 'groups', ...this.config.METRICCORE_SCOPES].join(' '),
        );
    }
    const response = await fetch(metadata.token_endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers,
      body,
    }).catch(() => {
      throw failure('Identity provider token exchange failed.');
    });
    const responseBody = await response.json().catch(() => undefined);
    if (
      !response.ok &&
      responseBody &&
      typeof responseBody === 'object' &&
      'error' in responseBody &&
      responseBody.error === 'invalid_grant'
    )
      throw failure('Identity provider authorization expired. Reconnect the connector.');
    const token = z
      .object({
        access_token: z.string().min(1),
        id_token: z.string().min(1).optional(),
        refresh_token: z.string().min(1).optional(),
        token_type: z.string(),
        expires_in: z.number().int().positive().max(86400),
        scope: z.string().optional(),
        error: z.string().optional(),
      })
      .safeParse(responseBody);
    if (!token.success || !response.ok || token.data.token_type.toLowerCase() !== 'bearer') {
      if (token.success && token.data.error === 'invalid_grant')
        throw failure('Identity provider authorization expired. Reconnect the connector.');
      throw failure('Identity provider token exchange failed.');
    }
    const result = token.data;
    const identity = result.id_token
      ? await this.verifyIdToken(result.id_token, expectedNonce)
      : undefined;
    if (params.grant_type === 'authorization_code' && !identity)
      throw failure('Identity provider did not return an ID token.');
    const user = identity ?? this.identityFromKey(expectedSub);
    if (expectedSub && user.sub !== expectedSub) throw failure('Account not authorized.');
    if (
      this.config.AUTH_PROVIDER === 'google' &&
      !this.config.ALLOWED_EMAILS?.includes(user.email ?? '')
    )
      throw failure('Account not authorized.');

    if (this.config.AUTH_PROVIDER === 'oidc') {
      const returnedScopes = new Set(result.scope?.split(/\s+/).filter(Boolean) ?? []);
      if (['groups', ...this.config.METRICCORE_SCOPES].some((scope) => !returnedScopes.has(scope)))
        throw failure('Identity provider did not grant the required MetricCore scopes.');
      if (result.refresh_token)
        this.store.put('oidc-refresh', user.sub, this.store.seal(user.sub, result.refresh_token));
      else if (!this.store.get('oidc-refresh', user.sub))
        throw failure('Identity provider did not grant offline access. Reconnect the connector.');
      if (identity) this.store.put('oidc-identity', user.sub, user);
      this.cache.set(user.sub, { token: result.access_token, exp: now() + result.expires_in });
    }
    return user;
  }

  private async verifyIdToken(token: string, nonce?: string): Promise<Identity> {
    const metadata = await this.metadata();
    const client = oidcClient(this.config);
    this.jwks ??= this.injectedJwks ?? createRemoteJWKSet(new URL(metadata.jwks_uri));
    const { payload } = await jwtVerify(token, this.jwks, {
      issuer: this.issuer,
      audience: client.id,
      algorithms: ['RS256', 'ES256'],
      maxTokenAge: '1h',
      requiredClaims: ['exp', 'iat', 'sub', ...(nonce ? ['nonce'] : [])],
    }).catch(() => {
      throw failure('Identity provider ID token verification failed.');
    });
    const claims = z
      .object({
        sub: z.string().min(1),
        email: z
          .email()
          .transform((value) => value.toLowerCase())
          .optional(),
        email_verified: z.literal(true).optional(),
        aud: z.union([z.string(), z.array(z.string())]),
        nonce: z.string().optional(),
        azp: z.string().optional(),
      })
      .safeParse(payload);
    if (
      !claims.success ||
      (nonce !== undefined && claims.data.nonce !== nonce) ||
      (claims.success &&
        ((claims.data.azp !== undefined && claims.data.azp !== client.id) ||
          (Array.isArray(claims.data.aud) &&
            claims.data.aud.length > 1 &&
            claims.data.azp !== client.id)))
    )
      throw failure('Identity provider claims are invalid.');
    if (claims.data.email && claims.data.email_verified !== true)
      throw failure('Identity provider claims are invalid.');
    if (this.config.AUTH_PROVIDER === 'google' && !claims.data.email)
      throw failure('Identity provider claims are invalid.');
    if (
      this.config.AUTH_PROVIDER === 'google' &&
      !this.config.ALLOWED_EMAILS?.includes(claims.data.email ?? '')
    )
      throw failure('Account not authorized.');
    return {
      sub: this.subject(this.issuer, claims.data.sub),
      issuer: this.issuer,
      providerSub: claims.data.sub,
      ...(claims.data.email && { email: claims.data.email }),
    };
  }

  private subject(issuer: string, subject: string) {
    return Buffer.from(issuer + '\0' + subject).toString('base64url');
  }

  private identityFromKey(sub?: string): Identity {
    if (!sub) throw failure('Identity provider refresh token is invalid.');
    const identity = this.store.get<Identity>('oidc-identity', sub);
    if (!identity || identity.sub !== sub)
      throw failure('Identity provider refresh token is invalid.');
    return identity;
  }

  async getMetricCoreAccessToken(sub: string): Promise<string> {
    if (this.config.AUTH_PROVIDER !== 'oidc')
      throw failure('MetricCore audience tokens require the configured OIDC provider.');
    const cached = this.cache.get(sub);
    if (cached && cached.exp > now() + 60) return cached.token;
    const pending = this.pending.get(sub);
    if (pending) return pending;
    const encrypted = this.store.get<string>('oidc-refresh', sub);
    if (!encrypted) throw failure('MetricCore authorization expired. Reconnect the connector.');
    const task = this.exchange(
      {
        grant_type: 'refresh_token',
        refresh_token: this.store.open(sub, encrypted),
      },
      undefined,
      sub,
    )
      .then(() => {
        const renewed = this.cache.get(sub);
        if (!renewed) throw failure('Identity provider did not return a MetricCore access token.');
        return renewed.token;
      })
      .catch((error: unknown) => {
        if (error instanceof Error && error.message.includes('authorization expired')) {
          this.store.get('oidc-refresh', sub, true);
          this.cache.delete(sub);
        }
        throw error;
      })
      .finally(() => this.pending.delete(sub));
    this.pending.set(sub, task);
    return task;
  }
}
