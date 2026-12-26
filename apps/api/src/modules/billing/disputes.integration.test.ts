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
  const policies: string[] = [];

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
      await owner`DELETE FROM support_tickets WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM usage_counters WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${users}::uuid[])`;
      // Clean-up only: `consent_records` is append-only (as in preferences.integration.test.ts).
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records WHERE user_id = ANY(${users}::uuid[])`;
      });
      await owner`DELETE FROM invoices WHERE user_id = ANY(${users}::uuid[])`;
      await owner`UPDATE transactions SET device_id = NULL, refund_policy_document_id = NULL
                   WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM devices WHERE user_id = ANY(${users}::uuid[])`;
    }
    if (policies.length > 0)
      await owner`DELETE FROM legal_documents WHERE id = ANY(${policies}::uuid[])`;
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

  /**
   * A due date `days` from now. `overdue` is `evidence_due_by < now()`, so a fixed "future" date
   * fails once the calendar passes it (P-0662).
   */
  const fromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

  /** A web payment of $9.75 and a chargeback on it, as billing.disputes_sync copies one. */
  const disputed = async (due: string | null = fromNow(2), status = 'needs_response') => {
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
    const late = await disputed(fromNow(7));
    const soon = await disputed(fromNow(1));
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
      evidence: [],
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

  // P-1042 (TRX-818): opening a dispute shows its evidence pack, and building the pack answers
  // with it, so each writes `member.view` for the paying member; an unknown id writes nothing.
  test('P-1042: opening a dispute or building its pack writes member.view for the member', async () => {
    const store = postgresDisputeStore(database);
    const d = await disputed();
    const viewsOf = async (memberId: string) =>
      (
        await owner<{ action: string; target_type: string; permission_key: string }[]>`
          SELECT action, target_type, permission_key FROM admin_audit_log
           WHERE action = 'member.view' AND target_id = ${memberId} ORDER BY created_at, id`
      ).map((r) => ({ ...r }));
    const read: AuditContext = {
      actorKind: 'admin',
      adminId: admin,
      permissionKey: 'billing.read',
    };
    const opened = await store.view(read, d.id);
    expect(opened).toMatchObject({ id: d.id, user_id: d.user });
    expect(await viewsOf(d.user)).toEqual([
      { action: 'member.view', target_type: 'users', permission_key: 'billing.read' },
    ]);
    const before = (
      await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM admin_audit_log WHERE action = 'member.view'`
    )[0]!.n;
    expect(await store.view(read, crypto.randomUUID())).toBeNull();
    const after = (
      await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM admin_audit_log WHERE action = 'member.view'`
    )[0]!.n;
    expect(after).toBe(before);
    // The plain read used by the stores' own checks writes nothing.
    await store.get(d.id);
    expect(await viewsOf(d.user)).toHaveLength(1);
    const pack = await store.buildEvidence(context('reviewing the chargeback'), d.id);
    expect(pack.evidence.length).toBeGreaterThan(0);
    expect(await viewsOf(d.user)).toEqual([
      { action: 'member.view', target_type: 'users', permission_key: 'billing.read' },
      { action: 'member.view', target_type: 'users', permission_key: 'billing.disputes' },
    ]);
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

  test('the evidence pack: seven sections from what we hold, facts and counts only; rebuilt until decided', async () => {
    const store = postgresDisputeStore(database);
    // Nothing held yet but the payment: every section built, most not recorded.
    const bare = await disputed();
    const empty = await store.buildEvidence(context('reviewing the chargeback'), bare.id);
    expect(empty.evidence.map((s) => [s.key, s.recorded, s.included])).toEqual([
      ['receipt', false, true],
      ['terms', false, true],
      ['refund_policy', false, true],
      ['service', false, true],
      ['purchase_context', false, true],
      ['three_ds', false, true],
      ['communications', false, true],
    ]);
    expect(empty.evidence[0]!.facts).toEqual({
      product_code: bare.product,
      amount_usd_cents: 975,
      paid_at: '2026-12-01T10:00:00.000Z',
      invoice: null,
    });

    // Everything held: the invoice, consents, policy, grant and usage, device, 3-DS, tickets.
    const d = await disputed();
    const [policy] = await owner<{ id: string }[]>`
      INSERT INTO legal_documents (kind, version, locale, title, short_version_md, body_md)
      VALUES ('refund_policy', ${`9.${Math.floor(Math.random() * 1e6)}`}, 'en', 'Refunds', 'Short', 'Body')
      RETURNING id::text AS id`;
    policies.push(policy!.id);
    const [device] = await owner<{ id: string }[]>`
      INSERT INTO devices (user_id, fingerprint_hash, platform, model)
      VALUES (${d.user}::uuid, ${Buffer.alloc(32, 7)}, 'android', 'Pixel 9')
      RETURNING id::text AS id`;
    await owner`
      UPDATE transactions SET refund_policy_document_id = ${policy!.id}::uuid, three_ds_result = 'passed',
             device_id = ${device!.id}::uuid, ip_country = 'NG'
       WHERE id = ${d.transactionId}::uuid`;
    await owner`
      INSERT INTO invoices (user_id, transaction_id, number, line_description, subtotal_usd_cents,
                            total_usd_cents, billed_via, issued_at)
      VALUES (${d.user}::uuid, ${d.transactionId}::uuid, ${`1MM-2026-R${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`},
              'Premium, 1 month', 975, 975, 'flutterwave', '2026-12-01T10:01:00Z')`;
    for (const [kind, version, at] of [
      ['terms', '1.0', '2026-11-01T00:00:00Z'],
      ['terms', '1.1', '2026-11-20T00:00:00Z'],
      ['privacy', '2.0', '2026-11-20T00:00:00Z'],
      // Accepted after the payment: not evidence for it.
      ['terms', '1.2', '2026-12-05T00:00:00Z'],
    ] as const) {
      await owner`
        INSERT INTO consent_records (user_id, kind, action, version, screen_code, ip, user_agent, created_at)
        VALUES (${d.user}::uuid, ${kind}, 'granted', ${version}, 'B1', '203.0.113.9', 'test-agent', ${at})`;
    }
    await owner`
      INSERT INTO entitlement_grants (user_id, source, plan_code, starts_at, ends_at)
      VALUES (${d.user}::uuid, 'subscription', 'premium', '2026-12-01T10:00:05Z', '2026-12-31T10:00:05Z')`;
    // A stale grant, long before the payment: never the one this payment gave.
    await owner`
      INSERT INTO entitlement_grants (user_id, source, plan_code, starts_at, ends_at)
      VALUES (${d.user}::uuid, 'subscription', 'gold', '2026-10-01T00:00:00Z', '2026-10-31T00:00:00Z')`;
    for (const [metric, day, count] of [
      ['specs_viewed', '2026-12-02', 4],
      ['specs_viewed', '2026-12-03', 2],
      ['direct_specs_sent', '2026-12-03', 1],
      // Before the plan, and after its use so far: not counted.
      ['specs_viewed', '2026-11-20', 9],
      ['specs_viewed', '2027-01-05', 50],
    ] as const) {
      await owner`
        INSERT INTO usage_counters (user_id, metric, period_start, period_kind, count)
        VALUES (${d.user}::uuid, ${metric}, ${day}, 'day', ${count})`;
    }
    await owner`
      INSERT INTO support_tickets (user_id, channel, subject)
      VALUES (${d.user}::uuid, 'email', 'About my charge')`;
    // Messages sent: two in the plan's period, one before it (not counted).
    const other = crypto.randomUUID();
    await owner`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${other}, ${`dsp-${other}@example.invalid`}, 'Test', 'active', 10)`;
    users.push(other);
    const [a, b] = [d.user, other].sort() as [string, string];
    const [conversation] = await owner<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b) VALUES ('direct_spec', ${a}::uuid, ${b}::uuid)
      RETURNING id::text AS id`;
    for (const at of ['2026-11-25T12:00:00Z', '2026-12-02T12:00:00Z', '2026-12-03T12:00:00Z']) {
      await owner`
        INSERT INTO messages (conversation_id, sender_id, body, created_at)
        VALUES (${conversation!.id}::uuid, ${d.user}::uuid, 'Synthetic', ${at})`;
    }

    const pack = await store.buildEvidence(context('reviewing the chargeback'), d.id);
    const facts = Object.fromEntries(pack.evidence.map((s) => [s.key, s]));
    expect(pack.evidence.every((s) => s.recorded && s.included)).toBe(true);
    expect(facts.receipt!.facts).toMatchObject({
      invoice: { line_description: 'Premium, 1 month', total_usd_cents: 975, credit_usd_cents: 0 },
    });
    expect(facts.terms!.facts).toEqual({
      accepted: [
        { kind: 'privacy', version: '2.0', accepted_at: '2026-11-20T00:00:00.000Z' },
        { kind: 'terms', version: '1.1', accepted_at: '2026-11-20T00:00:00.000Z' },
      ],
    });
    expect(facts.refund_policy!.facts).toMatchObject({ document: { locale: 'en' } });
    expect(facts.service!.facts).toEqual({
      grant: {
        source: 'subscription',
        plan_code: 'premium',
        starts_at: '2026-12-01T10:00:05.000Z',
        ends_at: '2026-12-31T10:00:05.000Z',
        revoked_at: null,
      },
      usage: { direct_specs_sent: 1, specs_viewed: 6 },
      messages_sent: 2,
    });
    expect(facts.purchase_context!.facts).toEqual({ ip_country: 'NG', device_platform: 'android' });
    expect(facts.three_ds!.facts).toEqual({ result: 'passed' });
    expect(facts.communications!.facts).toEqual({
      tickets: [{ ref: expect.stringMatching(/^S-\d+$/), opened_at: expect.any(String) }],
    });
    // No member words, address, IP, agent or device model anywhere in the pack.
    const text = JSON.stringify(pack.evidence);
    for (const secret of ['About my charge', '203.0.113.9', 'test-agent', 'Pixel 9', '@example']) {
      expect(text).not.toContain(secret);
    }
    // Its audit row names the sections recorded, never their facts.
    const rows = await audited(d.id);
    expect(rows.at(-1)).toMatchObject({
      action: 'billing.dispute.evidence_build',
      permission_key: 'billing.disputes',
    });
    // Exactly the section names, and nothing else.
    expect(rows.at(-1)!.after).toEqual({ recorded: [...pack.evidence.map((s) => s.key)] });
    expect(JSON.stringify(rows)).not.toContain('Premium, 1 month');

    // A decline keeps the sections named; once decided the pack is not rebuilt.
    await store.decide(context('the plan was used'), d.id, {
      action: 'decline',
      comment: 'Service delivered and used.',
      sections: ['receipt', 'service', 'service', 'three_ds'],
    });
    const kept = await store.get(d.id);
    expect(kept!.evidence.filter((s) => s.included).map((s) => s.key)).toEqual([
      'receipt',
      'service',
      'three_ds',
    ]);
    expect((await audited(d.id)).at(-1)).toMatchObject({
      action: 'billing.dispute.submit',
      after: { decision: 'declined', sections: ['receipt', 'service', 'service', 'three_ds'] },
    });
    await expect(store.buildEvidence(context('again'), d.id)).rejects.toMatchObject({
      code: 'already_decided',
    });
    for (const status of ['won', 'closed']) {
      const shut = await disputed(null, status);
      await expect(store.buildEvidence(context('too late'), shut.id)).rejects.toMatchObject({
        code: 'not_pending',
      });
    }
    await expect(store.buildEvidence(context('none'), crypto.randomUUID())).rejects.toMatchObject({
      code: 'not_found',
    });
    // A decline without sections leaves the pack as built.
    const plain = await disputed();
    await store.buildEvidence(context('reviewing the chargeback'), plain.id);
    await store.decide(context('declining'), plain.id, {
      action: 'decline',
      comment: 'Used daily.',
    });
    expect((await store.get(plain.id))!.evidence.every((s) => s.included)).toBe(true);
  });

  test('the evidence pack: terms withdrawn before the payment are not shown as accepted', async () => {
    const store = postgresDisputeStore(database);
    const d = await disputed();
    for (const [action, at] of [
      ['granted', '2026-11-01T00:00:00Z'],
      ['withdrawn', '2026-11-20T00:00:00Z'],
    ] as const) {
      await owner`
        INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
        VALUES (${d.user}::uuid, 'terms', ${action}, '1.0', 'B1', ${at})`;
    }
    const pack = await store.buildEvidence(context('reviewing the chargeback'), d.id);
    expect(pack.evidence.find((s) => s.key === 'terms')).toMatchObject({
      recorded: false,
      facts: { accepted: [] },
    });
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

  // GAP-MOD14-55 (P-0641; coordinator, 16 Dec 2026): the pack never lists a safety-channel ticket,
  // whoever builds it, global `cases.read` included: nothing trust and safety's leaves the platform
  // for a payment processor. The member's other tickets are listed as before.
  test('the evidence pack: never a safety ticket, even for a builder holding global cases.read', async () => {
    const store = postgresDisputeStore(database);
    const refsOf = async (id: string) => {
      const pack = await store.buildEvidence(context('reviewing the chargeback'), id);
      const communications = pack.evidence.find((s) => s.key === 'communications')!;
      return ((communications.facts.tickets ?? []) as { ref: string }[]).map((t) => t.ref);
    };
    const d = await disputed();
    const kept: string[] = [];
    for (const channel of ['web_form', 'in_app_chat']) {
      const [row] = await owner<{ ref: string }[]>`
        INSERT INTO support_tickets (user_id, channel, subject)
        VALUES (${d.user}::uuid, ${channel}::ticket_channel_t, 'About my charge')
        RETURNING public_ref AS ref`;
      kept.push(row!.ref);
    }
    const [safety] = await owner<{ ref: string }[]>`
      INSERT INTO support_tickets (user_id, channel, subject, status)
      VALUES (${d.user}::uuid, 'safety', 'Safety report', 'pending_agent')
      RETURNING public_ref AS ref`;
    // The test admin holds no role: no cases.read.
    expect(await refsOf(d.id)).toEqual(kept);
    const [grant] = await owner<{ id: string }[]>`
      INSERT INTO admin_user_roles (admin_id, role_id, scope_kind, scope_value)
      SELECT ${admin}::uuid, id, 'global', NULL FROM admin_roles WHERE key = 'reviewer'
      RETURNING id::text AS id`;
    try {
      const refs = await refsOf(d.id);
      expect(refs).toEqual(kept);
      expect(refs).not.toContain(safety!.ref);
      const stored = JSON.stringify((await store.get(d.id))!.evidence);
      expect(stored).not.toContain(safety!.ref);
    } finally {
      await owner`DELETE FROM admin_user_roles WHERE id = ${grant!.id}::uuid`;
    }
  });
});
