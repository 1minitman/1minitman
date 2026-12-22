import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0246_detect_other_thresholds.sql (P-0847, TRX-621, MOD-17-WRK-02b): the six
// other detection keys describe their exact JSON shape and what they count, and every detection key
// is still unset (rule off until the owner sets it, GAP-MOD17-07).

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

describe.skipIf(!ready)('migration 0246: the other detection thresholds', () => {
  test('every detection key names its shape and stays null (off)', async () => {
    const rows = await owner<{ key: string; description: string; unset: boolean }[]>`
      SELECT key, description, value = 'null'::jsonb AS unset FROM remote_config
       WHERE key LIKE 'security.detect.%' ORDER BY key`;
    expect(rows).toHaveLength(8);
    for (const row of rows) {
      expect(row.unset).toBe(true);
      expect(row.description).toContain('"window_minutes": 1 to 1440');
    }
    const of = (rule: string) =>
      rows.find((row) => row.key === `security.detect.${rule}`)?.description ?? '';
    expect(of('signup_farming')).toContain('POST /v1/auth/email/start');
    expect(of('scraping')).toContain('GAP-MOD17-16');
    expect(of('webhook_forgery')).toContain('4xx');
  });
});
