import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import { PublicError, type Config } from '../config.js';
import { now, type Store } from '../store/db.js';

export type Identity = { sub: string; email: string };
const reconnect = () => new PublicError('Google authorization expired. Reconnect the connector.');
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
    if (result.error === 'invalid_grant') throw reconnect();
    if (!response.ok || !result.id_token) throw new PublicError('Google token exchange failed.');
    const { payload } = await jwtVerify(result.id_token, this.jwks, {
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience: c.GOOGLE_CLIENT_ID,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'sub'],
    });
    const { sub, email, exp } = z
      .object({
        sub: z.string().min(1),
        email: z.email().toLowerCase(),
        email_verified: z.literal(true),
        exp: z.number(),
      })
      .parse(payload);
    if (!c.ALLOWED_EMAILS.includes(email) || (expectedSub && expectedSub !== sub))
      throw new PublicError('Account not authorized.');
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
