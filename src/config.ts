import { z } from 'zod';
const required = z.string().trim().min(1);
const optional = z
  .string()
  .trim()
  .transform((value) => value || undefined)
  .optional();
const issuer = optional.pipe(
  z
    .url({ protocol: /^https$/ })
    .refine((value) => {
      const url = new URL(value);
      return !url.username && !url.password && !url.search && !url.hash;
    })
    .optional(),
);
const list = required.transform((value) =>
  value
    .toLowerCase()
    .split(',')
    .map((item) => item.trim()),
);
const base = z
  .url({ protocol: /^https$/ })
  .refine((s) => new URL(s).origin === s, 'Expected HTTPS origin without trailing slash');
const flag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((x) => x === 'true');
export const redirects = z.array(z.url()).min(1).max(20);
export const configuration = z
  .object({
    PUBLIC_BASE_URL: base,
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    TZ: required.default('Europe/Berlin').refine((v) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: v });
        return true;
      } catch {
        return false;
      }
    }),
    DB_PATH: required.default('./data/zwift-mcp.sqlite'),
    TOKEN_ENC_KEY: z.base64().refine((v) => Buffer.from(v, 'base64').length === 32),
    JWT_SIGNING_KEY: z
      .union([z.literal(''), z.base64().refine((v) => Buffer.from(v, 'base64').length >= 32)])
      .optional(),
    AUTH_PROVIDER: z.enum(['oidc', 'google']).default('google'),
    OIDC_ISSUER: issuer,
    OIDC_CLIENT_ID: optional,
    OIDC_CLIENT_SECRET: optional,
    GOOGLE_CLIENT_ID: optional,
    GOOGLE_CLIENT_SECRET: optional,
    ALLOWED_EMAILS: z
      .preprocess(
        (value) => (typeof value === 'string' && !value.trim() ? undefined : value),
        z.string().optional(),
      )
      .transform((value) =>
        value
          ?.toLowerCase()
          .split(',')
          .map((email) => email.trim()),
      ),
    ALLOWED_REDIRECT_HOSTS: list.default(['claude.ai', 'chatgpt.com', 'grok.com']),
    STATIC_CLIENTS: z
      .string()
      .default('[]')
      .transform((s, ctx) => {
        try {
          return JSON.parse(s) as unknown;
        } catch {
          ctx.addIssue({ code: 'custom', message: 'Invalid JSON' });
          return z.NEVER;
        }
      })
      .pipe(
        z.array(
          z.strictObject({
            client_id: required,
            client_secret: required,
            redirect_uris: redirects,
          }),
        ),
      ),
    METRICCORE_BASE_URL: base.default('https://metriccore.cloudfleet.de'),
    SESSION_V2_ALLOW_EXPERIMENTAL_WRITES: flag,
    METRICCORE_RESOURCE_URI: optional.pipe(
      z
        .url({ protocol: /^https$/ })
        .refine((value) => {
          const url = new URL(value);
          return !url.username && !url.password && !url.search && !url.hash;
        })
        .optional(),
    ),
    METRICCORE_SCOPES: z
      .string()
      .default('metriccore:read metriccore:write intervals:read intervals:write')
      .transform((value) => [...new Set(value.trim().split(/\s+/).filter(Boolean))])
      .pipe(z.array(z.string().regex(/^[\w:.-]+$/)).min(1)),
    STRAVA_ENABLED: flag,
    ZWIFT_UNOFFICIAL: flag,
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
  })
  .superRefine((value, ctx) => {
    if (value.AUTH_PROVIDER === 'google') {
      const emails = z.array(z.email()).min(1).safeParse(value.ALLOWED_EMAILS);
      if (!emails.success)
        ctx.addIssue({
          code: 'custom',
          path: ['ALLOWED_EMAILS'],
          message: 'Valid email addresses are required when AUTH_PROVIDER=google',
        });
    }
    const requiredFields =
      value.AUTH_PROVIDER === 'oidc'
        ? (['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET'] as const)
        : (['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'] as const);
    for (const field of requiredFields) {
      if (!value[field])
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `Required when AUTH_PROVIDER=${value.AUTH_PROVIDER}`,
        });
    }
  });
export type Config = z.infer<typeof configuration>;
export const metricCoreResource = (config: Config) =>
  config.METRICCORE_RESOURCE_URI ?? new URL('/api', config.METRICCORE_BASE_URL).href;
export const oidcClient = (config: Config) =>
  config.AUTH_PROVIDER === 'oidc'
    ? { id: config.OIDC_CLIENT_ID!, secret: config.OIDC_CLIENT_SECRET! }
    : {
        id: config.GOOGLE_CLIENT_ID!,
        secret: config.GOOGLE_CLIENT_SECRET!,
      };
export class PublicError extends Error {}
