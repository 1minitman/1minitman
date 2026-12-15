import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import type { AuditContext } from '../admin-access';
import { postgresDisputeStore } from './index';

// MOD-10-API-08b (P-0520; ADM A20; rule 23; TRX-308) on PostgreSQL: the dispute reads, and an
// admin's decision recorded once with its audit row and the `dispute:<id>` hand-off `billing.sync`
// applies (the worker's tests send it to Flutterwave). Rows this file makes are removed afterwards;
// the admin and audit rows stay, as in the other admin suites (the audit chain keeps them).

const url = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!url || !ownerUrl)('disputes on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  const admin = crypto.randomUUID();
  const users: string[] = [];
  const events: string[] = [];

  beforeAll(async () => {
    database = createDatabase({ url: url!, surface: 'admin', appEnv: 'local' });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    await owner`
      INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
      VALUES (${admin}, ${`dsp-${admin}@1minit.com`}, 'Synthetic Dispute Admin', 'Tester', 'active',
              'synthetic-not-a-real-hash')`;
  });

  afterAll(async () => {
    if (users.length > 0) {
      await owner`DELETE FROM disputes WHERE transaction_id IN
                    (SELECT id FROM transactions WHERE user_id = ANY(${users}::uuid[]))`;
      await owner`DELETE FROM transactions WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    await owner`DELETE FROM webhook_events WHERE event_id = ANY(${events}::text[])`;
    await owner.end();
    await database.close();
  });

  const context = (reason: string): AuditContext => ({
    actorKind: 'admin',
    adminId: admin,
    permissionKey: 'billing.disputes',
    reason,
  });

  /** A web payment of $9.75 and a chargeback on it, as billing.disputes_sync copies one. */
  const disputed = async (
    due: string | null = '2026-12-20T00:00:00Z',
    status = 'needs_response',
  ) => {
    const user = crypto.randomUUID();
    await owner`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${user}, ${`dsp-${user}@example.invalid`}, 'Test', 'active', 10)`;
    users.push(user);
    const [price] = await owner<{ id: string; product: number; code: string }[]>`
      SELECT pr.id::text AS id, p.id::int AS product, p.code FROM prices pr
        JOIN products p ON p.id = pr.product_id
       WHERE pr.provider = 'flutterwave' AND pr.valid_to IS NULL ORDER BY p.id LIMIT 1`;
    const flw = String(Math.floor(Math.random() * 1e12));
    const [tx] = await owner<{ id: string }[]>`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                occurred_at, environment)
      VALUES (${user}::uuid, ${price!.product}::smallint, ${price!.id}::uuid, 'flutterwave', ${flw},
              ${`flutterwave:dsp-${flw}`}, 'purchase', 'succeeded', 975, 'card',
              '2026-12-01T10:00:00Z', 'sandbox')
      RETURNING id::text AS id`;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO disputes (transaction_id, provider_dispute_id, reason, amount_usd_cents, status,
                            evidence_due_by)
      VALUES (${tx!.id}::uuid, ${`cb-${flw}`}, 'Fraudulent transaction', 975,
              ${status}::dispute_status_t, ${due}::timestamptz)
      RETURNING id::text AS id`;
    events.push(`dispute:${row!.id}`);
    return {
      id: row!.id,
      user,
      transactionId: tx!.id,
      product: price!.code,
      providerId: `cb-${flw}`,
    };
  };
  const handOff = async (id: string) =>
    (
      await owner<{ provider: string; status: string; payload: unknown }[]>`
        SELECT provider, status, payload FROM webhook_events WHERE event_id = ${`dispute:${id}`}`
    ).map((r) => ({ ...r }));
  const audited = async (id: string) =>
    (
      await owner<{ action: string; permission_key: string; reason: string; after: unknown }[]>`
        SELECT action, permission_key, reason, after FROM admin_audit_log
         WHERE target_type = 'disputes' AND target_id = ${id} ORDER BY created_at, id`
    ).map((r) => ({ ...r }));

  test('reads: the list soonest due first, by status or transaction; the detail with its payment', async () => {
    const store = postgresDisputeStore(database);
    const late = await disputed('2026-12-25T00:00:00Z');
    const soon = await disputed('2026-12-18T00:00:00Z');
    const past = await disputed('2020-01-01T00:00:00Z');
    const won = await disputed(null, 'won');
    const mine = (items: { id: string }[]) =>
      items.map((d) => d.id).filter((id) => [late.id, soon.id, past.id, won.id].includes(id));
    expect(mine(await store.list({}))).toEqual([past.id, soon.id, late.id, won.id]);
    expect(mine(await store.list({ status: 'won' }))).toEqual([won.id]);
    expect(await store.list({ transactionId: soon.transactionId })).toHaveLength(1);
    const detail = await store.get(past.id);
    expect(detail).toEqual({
      id: past.id,
      transaction_id: past.transactionId,
      user_id: past.user,
      provider_dispute_id: past.providerId,
      reason: 'Fraudulent transaction',
      amount_usd_cents: 975,
      status: 'needs_response',
      evidence_due_by: '2020-01-01T00:00:00.000Z',
      overdue: true,
      evidence_submitted_at: null,
      closed_at: null,
      decision: null,
      decided_by: null,
      decided_at: null,
      created_at: expect.any(String),
      transaction: {
        kind: 'purchase',
        status: 'succeeded',
        amount_usd_cents: 975,
        product_code: past.product,
        occurred_at: '2026-12-01T10:00:00.000Z',
      },
    });
    expect((await store.get(soon.id))?.overdue).toBe(false);
    expect(await store.get(crypto.randomUUID())).toBeNull();
  });

  test('an accept: recorded once with its audit row and hand-off; a second decision answers 409', async () => {
    const store = postgresDisputeStore(database);
    const d = await disputed();
    const accepted = await store.decide(context('the charge was the member’s own'), d.id, {
      action: 'accept',
    });
    expect(accepted).toMatchObject({
      id: d.id,
      status: 'needs_response',
      decision: 'accepted',
      decided_by: admin,
    });
    expect(accepted.decided_at).toEqual(expect.any(String));
    expect(await handOff(d.id)).toEqual([
      {
        provider: 'flutterwave',
        status: 'received',
        payload: { source: 'dispute', data: { dispute_id: d.id } },
      },
    ]);
    expect(await audited(d.id)).toEqual([
      {
        action: 'billing.dispute.accept',
        permission_key: 'billing.disputes',
        reason: 'the charge was the member’s own',
        after: { decision: 'accepted' },
      },
    ]);
    for (const action of ['accept', 'decline'] as const) {
      await expect(
        store.decide(context('changing my mind'), d.id, { action, comment: 'later' }),
      ).rejects.toMatchObject({ code: 'already_decided' });
    }
    expect(await audited(d.id)).toHaveLength(1);
    expect(await handOff(d.id)).toHaveLength(1);
  });

  test('a decline: recorded with the comment for Flutterwave, its audit row and hand-off', async () => {
    const store = postgresDisputeStore(database);
    const d = await disputed();
    const declined = await store.decide(context('the member used the plan all month'), d.id, {
      action: 'decline',
      comment: 'Service delivered; the member used it daily.',
    });
    expect(declined).toMatchObject({ decision: 'declined', decided_by: admin });
    expect(await handOff(d.id)).toEqual([
      {
        provider: 'flutterwave',
        status: 'received',
        payload: {
          source: 'dispute',
          data: { dispute_id: d.id, comment: 'Service delivered; the member used it daily.' },
        },
      },
    ]);
    expect(await audited(d.id)).toMatchObject([
      { action: 'billing.dispute.submit', after: { decision: 'declined' } },
    ]);
  });

  test('a decided dispute no longer open still answers already_decided, not not_pending', async () => {
    const store = postgresDisputeStore(database);
    const d = await disputed();
    await store.decide(context('declining'), d.id, { action: 'decline', comment: 'Used daily.' });
    // billing.sync applied it: under review now.
    await owner`UPDATE disputes SET status = 'under_review' WHERE id = ${d.id}::uuid`;
    for (const action of ['accept', 'decline'] as const) {
      await expect(
        store.decide(context('again'), d.id, { action, comment: 'Again.' }),
      ).rejects.toMatchObject({ code: 'already_decided' });
    }
    expect(await audited(d.id)).toHaveLength(1);
  });

  test('a dispute no longer open, or none, is refused with nothing written', async () => {
    const store = postgresDisputeStore(database);
    for (const status of ['under_review', 'won', 'lost', 'closed']) {
      const d = await disputed(null, status);
      await expect(
        store.decide(context('too late to decide'), d.id, { action: 'accept' }),
      ).rejects.toMatchObject({ code: 'not_pending' });
      expect(await handOff(d.id)).toEqual([]);
      expect(await audited(d.id)).toEqual([]);
    }
    await expect(
      store.decide(context('no such dispute'), crypto.randomUUID(), { action: 'accept' }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});
