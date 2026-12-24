import { configuration } from '../src/config.js';
export const config = configuration.parse({
  PUBLIC_BASE_URL: 'https://mcp.example.org',
  DB_PATH: ':memory:',
  TOKEN_ENC_KEY: Buffer.alloc(32, 1).toString('base64'),
  AUTH_PROVIDER: 'oidc',
  OIDC_ISSUER: 'https://id.example.org',
  OIDC_CLIENT_ID: 'example',
  OIDC_CLIENT_SECRET: 'secret',
  LOG_LEVEL: 'silent',
});
