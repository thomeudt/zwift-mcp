import { configuration } from '../src/config.js';
export const config = configuration.parse({
  PUBLIC_BASE_URL: 'https://mcp.example.org',
  DB_PATH: ':memory:',
  TOKEN_ENC_KEY: Buffer.alloc(32, 1).toString('base64'),
  GOOGLE_CLIENT_ID: 'example',
  GOOGLE_CLIENT_SECRET: 'secret',
  ALLOWED_EMAILS: 'test@example.org',
  INTERVALS_API_KEY: 'test',
  INTERVALS_ATHLETE_ID: 'i123',
  LOG_LEVEL: 'silent',
});
