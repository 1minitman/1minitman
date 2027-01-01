import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { postgresFailureNotifier } from '../platform/failure-notifier';
import { testAdminHolding } from '../platform/test-admins';
import {
  DISPUTE_PACK_ALERT_AFTER,
  DISPUTE_PACK_BATCH,
  DISPUTE_PACK_JOB,
  disputePackKey,
  runDisputePacks,
} from './dispute-pack';

// P-1330 (TRX-1104; GAP-MOD10-81) on PostgreSQL with a stand-in bucket: a declined dispute's kept
// evidence sections are rendered once and stored, and `evidence_pdf_storage_key` is set; an
// undecided or accepted one is not; a failed store leaves the key empty for the next run. Every run
// is scoped to the disputes a test made.

describe.skipIf(!databaseTestsReady || !migrationUrl)('dispute evidence pack PDF', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const members: string[] = [];

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    owner = postgres(migrationUrl!, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    if (members.length > 0) {
      await owner`DELETE FROM disputes WHERE transaction_id IN
                    (SELECT id FROM transactions WHERE user_id = ANY(${members}::uuid[]))`;
      await owner`DELETE FROM transactions WHERE user_id = ANY(${members}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${members}::uuid[])`;
    }
    await owner.end();
    await worker.close();
  });

  const DECIDED_AT = new Date('2027-01-02T09:30:00.000Z');
  const dispute = async (
    decision: 'declined' | 'accepted' | null,
    sections: unknown[] = [],
    /** P-1386: a decision time of its own, so an order test never rests on an id tie. */
    decidedAt: Date = DECIDED_AT,
  ): Promise<string> => {
    const user = crypto.randomUUID();
    members.push(user);
    await owner`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${user}, ${`dpk-${user}@example.invalid`}, 'Test', 'active', 10)`;
    const [price] = await owner<{ id: string; product_id: number }[]>`
      SELECT pr.id::text AS id, pr.product_id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'premium_monthly' AND pr.provider = 'flutterwave'
       ORDER BY pr.version DESC LIMIT 1`;
    const txId = `dpk-${crypto.randomUUID()}`;
    const [tx] = await owner<{ id: string }[]>`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                environment)
      VALUES (${user}, ${price!.product_id}, ${price!.id}, 'flutterwave', ${txId},
              ${`flutterwave:${txId}`}, 'purchase', 'disputed', 250, 'card', 'production')
      RETURNING id::text AS id`;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO disputes (transaction_id, provider_dispute_id, reason, amount_usd_cents,
                            evidence_due_by, decision, decided_at, evidence_sections)
      VALUES (${tx!.id}, ${`cb-${crypto.randomUUID()}`}, 'fraudulent', 250,
              now() + interval '7 days', ${decision},
              ${decision ? decidedAt : null},
              ${owner.json(sections as postgres.JSONValue)})
      RETURNING id::text AS id`;
    return row!.id;
  };
  const keyOf = async (id: string) =>
    (
      await owner<{ key: string | null }[]>`
        SELECT evidence_pdf_storage_key AS key FROM disputes WHERE id = ${id}::uuid`
    )[0]!.key;

  test('a declined dispute is rendered once with its kept sections; undecided and accepted are not', async () => {
    const declined = await dispute('declined', [
      {
        key: 'receipt',
        recorded: true,
        included: true,
        facts: { product_code: 'premium_monthly' },
      },
      { key: 'purchase_context', recorded: true, included: false, facts: { ip_country: 'NG' } },
    ]);
    const open = await dispute(null);
    const accepted = await dispute('accepted');
    const s3 = startLocalS3();
    let failing = true;
    const target = {
      endpoint: s3.endpoint,
      credentials: { ...s3.credentials, region: 'auto' },
      bucket: 'evidence',
      fetch: (async (input: string | URL | Request, init?: RequestInit) =>
        failing ? new Response(null, { status: 500 }) : fetch(input, init)) as typeof fetch,
    };
    const logged: { dispute: string; fields: string[] }[] = [];
    const failed: string[] = [];
    const deps = {
      database: worker,
      target,
      onRendered: (dispute: string, fields: string[]) => logged.push({ dispute, fields }),
      onRenderFailed: (dispute: string) => failed.push(dispute),
    };
    const only = { onlyDisputes: [declined, open, accepted] };
    try {
      // The store fails: nothing is set, and the next run tries again.
      expect(await runDisputePacks(deps, only)).toEqual({ rendered: 0, failed: 1 });
      expect(failed).toEqual([declined]);
      expect(await keyOf(declined)).toBeNull();

      failing = false;
      expect(await runDisputePacks(deps, only)).toEqual({ rendered: 1, failed: 0 });
      const key = disputePackKey(declined, new Date('2027-01-02T09:30:00.000Z'));
      expect(await keyOf(declined)).toBe(key);
      const pdf = new TextDecoder().decode(s3.objects.get(`evidence/${key}`)!.body);
      expect(pdf.startsWith('%PDF-1.4')).toBe(true);
      expect(pdf).toContain('(receipt.product_code: premium_monthly)');
      expect(pdf).not.toContain('ip_country');
      // The log names the fields printed, never a value.
      expect(logged).toEqual([
        {
          dispute: declined,
          fields: [
            'dispute_id',
            'provider_dispute_id',
            'reason',
            'amount_usd_cents',
            'evidence_due_by',
            'decided_at',
            'receipt.recorded',
            'receipt.product_code',
          ],
        },
      ]);
      expect(JSON.stringify(logged)).not.toContain('premium_monthly');
      expect([await keyOf(open), await keyOf(accepted)]).toEqual([null, null]);

      // Once stored, never again.
      expect(await runDisputePacks(deps, only)).toEqual({ rendered: 0, failed: 0 });
    } finally {
      await s3.stop();
    }
  });

  test('without a bucket nothing is rendered', async () => {
    const declined = await dispute('declined');
    expect(
      await runDisputePacks({ database: worker, target: null }, { onlyDisputes: [declined] }),
    ).toEqual({ rendered: 0, failed: 0 });
    expect(await keyOf(declined)).toBeNull();
  });
  test('P-1356: 50 disputes that always fail do not block the 51st; the next run takes it first', async () => {
    // P-1386 (TRX-1161): each a second after the one before, so the 51st is strictly the last by
    // decision. With one shared decision time the order fell to the ids, and uuid_v7 orders ids
    // within a millisecond at random (the control below): the 51st could sort into the first 50.
    const all: string[] = [];
    for (let i = 0; i < DISPUTE_PACK_BATCH + 1; i += 1) {
      all.push(await dispute('declined', [], new Date(DECIDED_AT.getTime() + i * 1000)));
    }
    const failing = new Set(all.slice(0, DISPUTE_PACK_BATCH));
    const last = all[DISPUTE_PACK_BATCH]!;
    const s3 = startLocalS3();
    const target = {
      endpoint: s3.endpoint,
      credentials: { ...s3.credentials, region: 'auto' },
      bucket: 'evidence',
      fetch: (async (input: string | URL | Request, init?: RequestInit) =>
        [...failing].some((id) => String(input).includes(id))
          ? new Response(null, { status: 500 })
          : fetch(input, init)) as typeof fetch,
    };
    const only = { onlyDisputes: all };
    try {
      // The first run takes the 50 oldest, never tried: all fail, the 51st is not reached.
      expect(await runDisputePacks({ database: worker, target }, only)).toEqual({
        rendered: 0,
        failed: DISPUTE_PACK_BATCH,
      });
      expect(await keyOf(last)).toBeNull();
      // The next run takes the never-tried 51st first.
      const second = await runDisputePacks({ database: worker, target }, only);
      expect(second.rendered).toBe(1);
      expect(await keyOf(last)).not.toBeNull();
    } finally {
      await s3.stop();
    }
  });

  test('P-1356: the fifth failure in a row raises one alert, none before and none again; a success resets the count', async () => {
    const watcher = await testAdminHolding(worker.sql, ['jobs.read']);
    const stuck = await dispute('declined');
    const s3 = startLocalS3();
    let failing = true;
    const target = {
      endpoint: s3.endpoint,
      credentials: { ...s3.credentials, region: 'auto' },
      bucket: 'evidence',
      fetch: (async (input: string | URL | Request, init?: RequestInit) =>
        failing ? new Response(null, { status: 500 }) : fetch(input, init)) as typeof fetch,
    };
    const deps = { database: worker, target, notifier: postgresFailureNotifier(worker) };
    const only = { onlyDisputes: [stuck] };
    const failuresOf = async () =>
      (
        await owner<{ n: number }[]>`
          SELECT evidence_pdf_failures AS n FROM disputes WHERE id = ${stuck}::uuid`
      )[0]!.n;
    const alerts = () => watcher.jobFailed(DISPUTE_PACK_JOB, `dispute-pack:${stuck}`);
    try {
      for (let run = 1; run < DISPUTE_PACK_ALERT_AFTER; run += 1) {
        await runDisputePacks(deps, only);
      }
      expect(await failuresOf()).toBe(DISPUTE_PACK_ALERT_AFTER - 1);
      expect(await alerts()).toBe(0);
      await runDisputePacks(deps, only);
      expect(await alerts()).toBe(1);
      await runDisputePacks(deps, only);
      expect(await alerts()).toBe(1);
      failing = false;
      expect(await runDisputePacks(deps, only)).toEqual({ rendered: 1, failed: 0 });
      expect(await failuresOf()).toBe(0);
    } finally {
      await s3.stop();
      await watcher.remove();
    }
  });
  test('P-1386 control: uuid_v7 ids made in one millisecond are not in the order they were made', async () => {
    // Why the rotation test gives each dispute its own decision time: a tie on decided_at falls to
    // the id, and within a millisecond uuid_v7 is random after the time prefix.
    const ids = await owner<{ id: string }[]>`
      SELECT uuid_v7(TIMESTAMPTZ '2027-01-02 09:30:00+00')::text AS id FROM generate_series(1, 200)
      ORDER BY 1`;
    const made = await owner<{ id: string }[]>`
      SELECT uuid_v7(TIMESTAMPTZ '2027-01-02 09:30:00+00')::text AS id FROM generate_series(1, 200)`;
    const sorted = [...made.map((r) => r.id)].sort();
    expect(made.map((r) => r.id)).not.toEqual(sorted);
    // The same millisecond prefix throughout: only the random part tells them apart.
    expect(new Set(ids.map((r) => r.id.slice(0, 13))).size).toBe(1);
  });
});
