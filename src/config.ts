import { z } from 'zod';
const required = z.string().trim().min(1);
const list = required.transform((s) =>
  s
    .toLowerCase()
    .split(',')
    .map((x) => x.trim()),
);
const base = z
  .url({ protocol: /^https$/ })
  .refine((s) => new URL(s).origin === s, 'Expected HTTPS origin without trailing slash');
const flag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((x) => x === 'true');
export const redirects = z.array(z.url()).min(1).max(20);
export const configuration = z.object({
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
  GOOGLE_CLIENT_ID: required,
  GOOGLE_CLIENT_SECRET: required,
  ALLOWED_EMAILS: list.pipe(z.array(z.email()).min(1)),
  ALLOWED_REDIRECT_HOSTS: list.default(['claude.ai', 'chatgpt.com']),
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
        z.strictObject({ client_id: required, client_secret: required, redirect_uris: redirects }),
      ),
    ),
  INTERVALS_API_KEY: required,
  INTERVALS_ATHLETE_ID: z.string().regex(/^[\w-]+$/),
  INTERVALS_WORKOUT_TYPE: required.default('VirtualRide'),
  METRICCORE_BASE_URL: base.default('https://metriccore.cloudfleet.de'),
  STRAVA_ENABLED: flag,
  ZWIFT_UNOFFICIAL: flag,
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});
export type Config = z.infer<typeof configuration>;
export class PublicError extends Error {}
