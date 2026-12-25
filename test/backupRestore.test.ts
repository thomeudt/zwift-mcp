import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { config } from './config.js';

it('restores a WAL snapshot with its encrypted records using the original key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zwift-mcp-restore-'));
  const source = join(dir, 'source.sqlite');
  const backup = join(dir, 'backup.sqlite');
  const restored = join(dir, 'restored.sqlite');
  const store = new Store({ ...config, DB_PATH: source });
  let restoredStore: Store | undefined;
  try {
    store.db.pragma('wal_autocheckpoint = 0');
    store.put('synthetic', 'record', { token: store.seal('user', 'test-token') });
    expect(existsSync(source + '-wal')).toBe(true);
    await store.db.backup(backup);
    store.put('synthetic', 'later', { value: 'after-backup' });
    copyFileSync(backup, restored);

    restoredStore = new Store({ ...config, DB_PATH: restored });
    expect(restoredStore.db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(restoredStore.db.pragma('foreign_key_check')).toEqual([]);
    const record = restoredStore.get<{ token: string }>('synthetic', 'record');
    if (!record) throw new Error('Restored record is missing');
    expect(restoredStore.open('user', record.token)).toBe('test-token');
    expect(restoredStore.get('synthetic', 'later')).toBeUndefined();
  } finally {
    restoredStore?.db.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
