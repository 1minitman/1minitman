import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDatabase } from './client';
import { applyOtpReceipt, OTP_RECEIPT_WINDOW_HOURS, recordOtpSend } from './otp-delivery';
import { databaseReady } from './test-env';
import { withAdminTx, type Tx } from './transactions';

// P-1490 (TRX-1265; GAP-MOD18-12): the send result and the provider's receipts reach a one-time
// code's delivery columns (migration 0278), as the API (`app_api`) and the worker (`app_worker`).
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = createDatabase({ url: urls.owner ?? '', surface: 'admin', appEnv: 'local', max: 1 });
afterAll(() => owner.close());
class Rollback extends Error {}

const SENT = new Date('2026-12-20T12:00:00Z');
const later = (seconds: number) => new Date(SENT.getTime() + seconds * 1000);
// A synthetic message id in Twilio's shape, built so no literal looks like a credential.
const messageId = (n: number) => `SM${String(n).padStart(32, '0')}`;

/** One phone code created at `SENT` (or `createdAt`); its id. */
const challenge = async (tx: Tx, createdAt: Date = SENT) => {
  const [row] = (await tx.execute(sql`
    INSERT INTO otp_challenges (purpose, channel, destination_hash, code_hash, expires_at,
                                max_attempts, created_at, country)
    VALUES ('phone_verify', 'sms'::otp_channel_t,
            sha256(convert_to(${crypto.randomUUID()}, 'UTF8')), 'synthetic',
            ${new Date(createdAt.getTime() + 300_000).toISOString()}::timestamptz, 3,
            ${createdAt.toISOString()}::timestamptz,
            'QY')
    RETURNING id::text AS id`)) as unknown as { id: string }[];
  return row!.id;
};

const columns = async (tx: Tx, id: string) => {
  const [row] = (await tx.execute(sql`
    SELECT provider, provider_msg_id, delivered_at, delivery_failed_at
      FROM otp_challenges WHERE id = ${id}::uuid`)) as unknown as {
    provider: string | null;
    provider_msg_id: string | null;
    delivered_at: Date | string | null;
    delivery_failed_at: Date | string | null;
  }[];
  const iso = (v: Date | string | null) => (v === null ? null : new Date(v).toISOString());
  return {
    provider: row!.provider,
    id: row!.provider_msg_id,
    delivered: iso(row!.delivered_at),
    failed: iso(row!.delivery_failed_at),
  };
};

/** Runs `fn` as `role` in a transaction that is always rolled back. */
const rolledBack = async <T>(fn: (tx: Tx, as: (role: string) => Promise<void>) => Promise<T>) => {
  let seen: T | undefined;
  try {
    await withAdminTx(owner, async (tx) => {
      const as = async (role: string) => {
        await tx.execute(sql`RESET ROLE`);
        await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));
      };
      seen = await fn(tx, as);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return seen as T;
};

describe.skipIf(!ready)('P-1490 · OTP delivery receipts', () => {
  test('an accepted send stores the message id; the receipts set delivered and failed once, first time kept', async () => {
    const seen = await rolledBack(async (tx, as) => {
      const id = await challenge(tx);
      await as('app_api');
      await recordOtpSend(tx, {
        challengeId: id,
        provider: 'twilio',
        result: { providerMessageId: messageId(1) },
      });
      const sent = await columns(tx, id);
      await as('app_worker');
      const receipt = (outcome: 'delivered' | 'failed', seconds: number) =>
        applyOtpReceipt(tx, {
          provider: 'twilio',
          providerMessageId: messageId(1),
          outcome,
          at: later(seconds),
        });
      const matched = [await receipt('failed', 20), await receipt('delivered', 30)];
      // A repeated receipt keeps the first time of each outcome.
      matched.push(await receipt('delivered', 90), await receipt('failed', 95));
      return { sent, matched, after: await columns(tx, id) };
    });
    expect(seen.sent).toEqual({
      provider: 'twilio',
      id: messageId(1),
      delivered: null,
      failed: null,
    });
    expect(seen.matched).toEqual([true, true, true, true]);
    expect(seen.after).toEqual({
      provider: 'twilio',
      id: messageId(1),
      delivered: later(30).toISOString(),
      failed: later(20).toISOString(),
    });
  });

  test('a send the provider refused is failed at once, with no message id', async () => {
    const seen = await rolledBack(async (tx, as) => {
      const id = await challenge(tx);
      await as('app_api');
      await recordOtpSend(tx, {
        challengeId: id,
        provider: 'twilio',
        result: { refused: true },
        at: later(1),
      });
      return columns(tx, id);
    });
    expect(seen).toEqual({
      provider: 'twilio',
      id: null,
      delivered: null,
      failed: later(1).toISOString(),
    });
  });

  test('a receipt for another message, another provider or a code older than the window changes nothing', async () => {
    const seen = await rolledBack(async (tx, as) => {
      const recent = await challenge(tx);
      const old = await challenge(
        tx,
        new Date(SENT.getTime() - (OTP_RECEIPT_WINDOW_HOURS + 1) * 3600_000),
      );
      await as('app_api');
      await recordOtpSend(tx, {
        challengeId: recent,
        provider: 'twilio',
        result: { providerMessageId: messageId(2) },
      });
      await recordOtpSend(tx, {
        challengeId: old,
        provider: 'twilio',
        result: { providerMessageId: messageId(3) },
      });
      await as('app_worker');
      const receipt = (provider: string, n: number) =>
        applyOtpReceipt(tx, {
          provider,
          providerMessageId: messageId(n),
          outcome: 'delivered',
          at: later(30),
        });
      const matched = [
        await receipt('twilio', 9),
        await receipt('termii', 2),
        await receipt('twilio', 3),
      ];
      return { matched, recent: await columns(tx, recent), old: await columns(tx, old) };
    });
    expect(seen.matched).toEqual([false, false, false]);
    expect(seen.recent.delivered).toBeNull();
    expect(seen.old.delivered).toBeNull();
  });
});
