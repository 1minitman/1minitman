import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0244_detect_login_thresholds.sql (P-0846, TRX-620, MOD-17-WRK-02a): the two
// sign-in rules' keys describe their exact JSON shape, and every detection key is still unset
// (rule off until the owner sets it, GAP-MOD17-07).

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0244: the sign-in detection thresholds', () => {
  test('the two keys name their shape; all eight detection keys stay null (off)', async () => {
    const rows = await owner<{ key: string; description: string; unset: boolean }[]>`
      SELECT key, description, value = 'null'::jsonb AS unset FROM remote_config
       WHERE key LIKE 'security.detect.%' ORDER BY key`;
    expect(rows).toHaveLength(8);
    expect(rows.every((row) => row.unset)).toBe(true);
    const of = (key: string) => rows.find((row) => row.key === key)?.description ?? '';
    expect(of('security.detect.credential_stuffing')).toContain(
      '{"window_minutes": 1 to 1440, "threshold": at least 1}',
    );
    expect(of('security.detect.password_spraying')).toContain('"accounts": at least 2');
    expect(of('security.detect.password_spraying')).toContain('each at most threshold times');
  });
});
