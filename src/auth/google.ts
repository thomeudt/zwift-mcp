import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import { PublicError, type Config } from '../config.js';
import { now, type Store } from '../store/db.js';

export type Identity = { sub: string; email: string };
export class GoogleFailure extends PublicError {
  constructor(
    readonly reason:
      | 'google_invalid_client'
      | 'google_token_exchange'
      | 'google_id_token'
      | 'google_claims'
      | 'email_not_allowed'
      | 'subject_mismatch'
      | 'google_invalid_grant'
      | 'missing_refresh_token',
    message: string,
  ) {
    super(message);
  }
}
const reconnect = (
  reason: 'google_invalid_grant' | 'missing_refresh_token' = 'missing_refresh_token',
) => new GoogleFailure(reason, 'Google authorization expired. Reconnect the connector.');
export class Google {
  private cache = new Map<string, { token: string; exp: number }>();
  private pending = new Map<string, Promise<string>>();
  constructor(
    private config: Config,
    private store: Store,
    private jwks: JWTVerifyGetKey = createRemoteJWKSet(
      new URL('https://www.googleapis.com/oauth2/v3/certs'),
    ),
  ) {}
  get callback() {
    return this.config.PUBLIC_BASE_URL + '/oauth/google/callback';
  }
  async exchange(params: Record<string, string>, expectedSub?: string) {
    const c = this.config;
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({
        ...params,
        client_id: c.GOOGLE_CLIENT_ID,
        client_secret: c.GOOGLE_CLIENT_SECRET,
      }),
    });
    const result = z
      .object({
        error: z.string().optional(),
        id_token: z.string().optional(),
        refresh_token: z.string().min(1).optional(),
      })
      .parse(await response.json());
    if (result.error === 'invalid_grant') throw reconnect('google_invalid_grant');
    if (!response.ok || !result.id_token)
      throw new GoogleFailure(
        result.error === 'invalid_client' ? 'google_invalid_client' : 'google_token_exchange',
        'Google token exchange failed.',
      );
    const { payload } = await jwtVerify(result.id_token, this.jwks, {
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience: c.GOOGLE_CLIENT_ID,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'sub'],
    }).catch(() => {
      throw new GoogleFailure('google_id_token', 'Google ID token verification failed.');
    });
    const claims = z
      .object({
        sub: z.string().min(1),
        email: z.email().toLowerCase(),
        email_verified: z.literal(true),
        exp: z.number(),
      })
      .safeParse(payload);
    if (!claims.success) throw new GoogleFailure('google_claims', 'Invalid Google identity.');
    const { sub, email, exp } = claims.data;
    if (!c.ALLOWED_EMAILS.includes(email))
      throw new GoogleFailure('email_not_allowed', 'Account not authorized.');
    if (expectedSub && expectedSub !== sub)
      throw new GoogleFailure('subject_mismatch', 'Account not authorized.');
    if (result.refresh_token)
      this.store.put('google', sub, this.store.seal(sub, result.refresh_token));
    else if (!this.store.get('google', sub)) throw reconnect();
    this.cache.set(sub, { token: result.id_token, exp });
    return { sub, email };
  }
  async getMetricCoreIdToken(sub: string): Promise<string> {
    const cached = this.cache.get(sub);
    if (cached && cached.exp > now() + 60) return cached.token;
    const pending = this.pending.get(sub);
    if (pending) return pending;
    const secret = this.store.get<string>('google', sub);
    if (!secret) throw reconnect();
    const task = this.exchange(
      { grant_type: 'refresh_token', refresh_token: this.store.open(sub, secret) },
      sub,
    )
      .then(() => this.cache.get(sub)!.token)
      .finally(() => this.pending.delete(sub));
    this.pending.set(sub, task);
    return task;
  }
}
