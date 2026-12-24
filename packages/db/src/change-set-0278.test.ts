import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { otpDelivery } from './analytics-otp';
import { createDatabase } from './client';
import { databaseReady } from './test-env';
import { withAdminTx } from './transactions';

// Proves migration 0278_otp_delivery_columns.sql (MOD-18-DB-04, P-0979; TRX-754; GAP-MOD18-12):
// otp_challenges keeps a country and the delivery receipts, the admin API may read them (and still
// no code hash), and `otp_delivery_success` counts a country's phone codes delivered ÷ sent.
const urls = {
  owner: process.env.DATABASE_MIGRATION_URL,
  admin: process.env.ADMIN_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = createDatabase({ url: urls.owner ?? '', surface: 'admin', appEnv: 'local', max: 1 });
afterAll(() => owner.close());
class Rollback extends Error {}

describe.skipIf(!ready)('0278 · the OTP delivery columns and measure', () => {
  test('the measure counts a country’s phone codes by their receipts; a delivered code is never also failed; other countries and e-mail codes are not counted', async () => {
    let seen: unknown;
    try {
      await withAdminTx(owner, async (tx) => {
        const day = '2026-12-20';
        const code = async (channel: string, country: string | null, receipt: string | null) =>
          tx.execute(sql`
            INSERT INTO otp_challenges (purpose, channel, destination_hash, code_hash, expires_at,
                                        max_attempts, created_at, country, delivered_at,
                                        delivery_failed_at)
            VALUES ('phone_verify', ${channel}::otp_channel_t,
                    sha256(convert_to(${crypto.randomUUID()}, 'UTF8')), 'synthetic',
                    ${`${day}T12:05:00Z`}::timestamptz, 3, ${`${day}T12:00:00Z`}::timestamptz,
                    ${country}, ${receipt === 'delivered' || receipt === 'both' ? sql`${`${day}T12:00:30Z`}::timestamptz` : null},
                    ${receipt === 'failed' || receipt === 'both' ? sql`${`${day}T12:00:30Z`}::timestamptz` : null})`);
        // QY (a reserved test country): three delivered, one failed, one with no receipt yet, and
        // one with both receipts (a failure, then a delivery): delivered, never also failed.
        for (const r of ['delivered', 'delivered', 'delivered', 'failed', null, 'both']) {
          await code('sms', 'QY', r);
        }
        await code('sms', 'QZ', 'delivered');
        await code('email', 'QY', 'delivered');
        await tx.execute(sql`SET LOCAL ROLE app_admin_api`);
        seen = await otpDelivery(tx, { from: day, to: day }, 'QY');
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    expect(seen).toEqual({ sent: 6, delivered: 4, failed: 1, rate: 0.6667 });
  });

  test('the admin API reads the country and the receipts, and still not the code hash', async () => {
    const outcome = async (column: string) => {
      try {
        await withAdminTx(owner, async (tx) => {
          await tx.execute(sql`SET LOCAL ROLE app_admin_api`);
          await tx.execute(sql.raw(`SELECT ${column} FROM otp_challenges LIMIT 1`));
        });
        return 'ok';
      } catch (error) {
        const e = error as { cause?: { code?: string }; code?: string };
        return e.cause?.code ?? e.code ?? String(error);
      }
    };
    expect(await outcome('country, delivered_at, delivery_failed_at')).toBe('ok');
    expect(await outcome('code_hash')).toBe('42501');
  });
});
