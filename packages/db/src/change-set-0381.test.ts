import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0381_phone_confirm_account_limit.sql (P-1446, TRX-1221): the
// `verify_phone.confirm.account` policy, per member, 10 an hour, no lockout, failing closed; a
// second run keeps an edited row. Writes run as the owner inside a transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0381_phone_confirm_account_limit.sql'),
  'utf8',
);

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

describe.skipIf(!ready)('migration 0381: verify_phone.confirm.account', () => {
  test('per member, 10 in an hour, no lockout, fail closed, active, on B2', async () => {
    const [row] = await owner<
      {
        scope: string;
        max: number;
        window: number;
        lockout: number | null;
        fail_closed: boolean;
        active: boolean;
        applies_to: string;
      }[]
    >`
      SELECT scope, max_requests AS max, window_seconds AS window, lockout_seconds AS lockout,
             fail_closed, is_active AS active, applies_to
        FROM rate_limit_policies WHERE key = 'verify_phone.confirm.account'`;
    expect({ ...row }).toEqual({
      scope: 'account',
      max: 10,
      window: 3600,
      lockout: null,
      fail_closed: true,
      active: true,
      applies_to: 'POST /v1/verification/phone/confirm',
    });
  });

  test('a second run keeps an edited row (ON CONFLICT DO NOTHING)', async () => {
    const kept = await owner
      .begin(async (tx) => {
        await tx`UPDATE rate_limit_policies SET max_requests = 3 WHERE key = 'verify_phone.confirm.account'`;
        await tx.unsafe(MIGRATION);
        const [row] = await tx<{ max: number }[]>`
          SELECT max_requests AS max FROM rate_limit_policies WHERE key = 'verify_phone.confirm.account'`;
        throw Object.assign(new Rollback(), { max: row?.max });
      })
      .catch((error: unknown) => {
        if (error instanceof Rollback) return (error as Rollback & { max: number }).max;
        throw error;
      });
    expect(kept).toBe(3);
  });
});
