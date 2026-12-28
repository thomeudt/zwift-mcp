import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';

const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as {
  version: string;
};

it.each([
  ['a1b2c3d', 'a1b2c3d'],
  [undefined, 'unknown'],
])('logs version and commit at startup for %s', async (buildCommit, expectedCommit) => {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  if (!address || typeof address === 'string') throw Error();
  await new Promise<void>((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      PATH: process.env.PATH,
      PUBLIC_BASE_URL: 'https://mcp.example.org',
      PORT: String(address.port),
      DB_PATH: ':memory:',
      TOKEN_ENC_KEY: Buffer.alloc(32, 1).toString('base64'),
      AUTH_PROVIDER: 'oidc',
      OIDC_ISSUER: 'https://id.example.org',
      OIDC_CLIENT_ID: 'example',
      OIDC_CLIENT_SECRET: 'private-test-secret',
      ...(buildCommit === undefined ? {} : { BUILD_COMMIT: buildCommit }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let errors = '';
  child.stdout.on('data', (data: Buffer) => (output += data.toString()));
  child.stderr.on('data', (data: Buffer) => (errors += data.toString()));
  const closed = once(child, 'close');
  try {
    await vi.waitFor(() => expect(output).toContain('"msg":"Listening"'), { timeout: 10000 });
    const entry: unknown = JSON.parse(output.trim());
    expect(entry).toMatchObject({ version, commit: expectedCommit, port: address.port });
    expect(output + errors).not.toContain('private-test-secret');
    expect(output + errors).not.toContain('private-test-token');
  } finally {
    child.kill('SIGTERM');
    await closed;
  }
});

it('rejects an invalid commit without logging its value', async () => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: { PATH: process.env.PATH, BUILD_COMMIT: 'private-test-token' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (data: Buffer) => (output += data.toString()));
  child.stderr.on('data', (data: Buffer) => (output += data.toString()));
  const [code] = await once(child, 'close');
  expect(code).toBe(1);
  expect(output).toContain('Invalid BUILD_COMMIT');
  expect(output).not.toContain('private-test-token');
});
