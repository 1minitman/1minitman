import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import postgres from 'postgres';
import { createMemberBillingStore, type MemberBillingStore } from './index';

// MOD-10-API-05a on PostgreSQL (P-0510, TRX-298; GAP-MOD10-33..36): BL1 and BL2 through the member
// connection, under 0118's row-level security and column bounds. Billing rows are written as the
// owner (the member API may write none of them), each run's own, and removed after in replica mode
// (the ledgers refuse deletes).

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const DAY = 86_400_000;

describe.skipIf(!memberUrl || !ownerUrl)(
  'member billing reads on PostgreSQL (MOD-10-API-05a)',
  () => {
    let database: Database;
    let owner: postgres.Sql;
    let store: MemberBillingStore;
    let production: MemberBillingStore;
    const made: string[] = [];
    let seq = 0;

    beforeAll(() => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
      owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
      store = createMemberBillingStore(database, { environments: ['production', 'sandbox'] });
      production = createMemberBillingStore(database, { environments: ['production'] });
    });
    afterAll(async () => {
      if (made.length > 0) {
        await owner`DELETE FROM webhook_events
                     WHERE provider = 'revenuecat'
                       AND event_id LIKE ANY(${made.map((id) => `restore:${id}:%`)}::text[])`;
        await owner.begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          for (const table of [
            'invoices',
            'transactions',
            'subscriptions',
            'trials',
            'payment_methods',
            'billing_customers',
            'account_restrictions',
            'users',
          ]) {
            const column = table === 'users' ? 'id' : 'user_id';
            await tx`DELETE FROM ${tx(table)} WHERE ${tx(column)} = ANY(${made}::uuid[])`;
          }
        });
      }
      await owner.end();
      await database.close();
    });

    const member = async (status = 'active') => {
      const id = crypto.randomUUID();
      made.push(id);
      await owner`INSERT INTO users (id, email, first_name, status)
                VALUES (${id}, ${`bill.${run}.${made.length}@example.test`}, 'Synthetic',
                        ${status}::account_status_t)`;
      return id;
    };
    const price = async (product: string, provider: string) => {
      const [row] = await owner<{ id: string; product_id: number }[]>`
      SELECT pr.id::text AS id, pr.product_id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = ${product} AND pr.provider = ${provider}::payment_provider_t
       ORDER BY pr.version DESC LIMIT 1`;
      return row!;
    };
    const subscription = async (
      id: string,
      over: {
        plan?: 'premium' | 'gold';
        provider?: string;
        status?: string;
        cancel?: boolean;
        scheduled?: string | null;
        grace?: boolean;
        trial?: boolean;
        environment?: 'production' | 'sandbox';
      } = {},
    ) => {
      const plan = over.plan ?? 'gold';
      const provider = over.provider ?? 'flutterwave';
      const p = await price(`${plan}_monthly`, provider);
      const now = Date.now();
      return owner`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end,
                                 cancel_at_period_end, grace_ends_at, trial_end,
                                 scheduled_plan_code, scheduled_change_at, environment)
      VALUES (${id}, ${plan}::plan_t, ${p.id}, ${provider}::payment_provider_t,
              ${`sub_vendor_${run}_${(seq += 1)}`}, ${over.status ?? 'active'}::subscription_status_t,
              ${new Date(now - 5 * DAY)}, ${new Date(now + 25 * DAY)}, ${over.cancel ?? false},
              ${over.grace ? new Date(now + 3 * DAY) : null}, ${over.trial ? new Date(now + 2 * DAY) : null},
              ${over.scheduled ?? null}::plan_t,
              ${over.scheduled ? new Date(now + 25 * DAY) : null}, ${over.environment ?? 'production'})
      RETURNING id::text AS id`.then(([row]) => row!.id as string);
    };
    const payment = async (
      id: string,
      at: Date,
      over: { environment?: string; provider?: string; invoice?: 'rendered' | 'unrendered' } = {},
    ) => {
      const provider = over.provider ?? 'flutterwave';
      const p = await price('gold_monthly', provider);
      seq += 1;
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                card_brand, card_last4, environment, occurred_at)
      VALUES (${id}, ${p.product_id}, ${p.id}, ${provider}::payment_provider_t,
              ${`txn_vendor_${run}_${seq}`}, ${`bill_${run}_${seq}`}, 'renewal', 'succeeded', 975,
              ${provider === 'flutterwave' ? 'card' : 'store'}::pay_method_t,
              ${provider === 'flutterwave' ? 'visa' : null}, ${provider === 'flutterwave' ? '4242' : null},
              ${over.environment ?? 'production'}, ${at})
      RETURNING id::text AS id`;
      if (!over.invoice) return { transaction: row!.id, invoice: null };
      const [inv] = await owner<{ id: string }[]>`
      INSERT INTO invoices (user_id, transaction_id, number, line_description, subtotal_usd_cents,
                            total_usd_cents, billed_via, pdf_storage_key, provider_invoice_id)
      VALUES (${id}, ${row!.id}, ${`1MM-2026-R${String(Date.now()).slice(-7)}${seq}`}, 'Gold, one month',
              975, 975, ${provider}::payment_provider_t,
              ${over.invoice === 'rendered' ? `invoices/${run}/${seq}.pdf` : null},
              ${`inv_vendor_${run}_${seq}`})
      RETURNING id::text AS id`;
      return { transaction: row!.id, invoice: inv!.id };
    };
    /** A statement as the member API, in `as`'s context (or none); its rows or the error code. */
    const asMember = async (as: string | null, query: SQL): Promise<unknown> => {
      try {
        const rows = as
          ? await withMemberTx(database, as, (tx) => tx.execute(query))
          : await database.db.execute(query);
        return [...rows];
      } catch (error) {
        const cause = (error as { cause?: { code?: string } }).cause;
        return cause?.code ?? (error as { code?: string }).code ?? String(error);
      }
    };

    test('BL1: the free plan has no banner and nothing else', async () => {
      const id = await member();
      expect(await store.billing(id)).toEqual({
        plan: 'free',
        banner: 'none',
        subscription: null,
        payment_method: null,
        trial: null,
        store_manage_url: null,
      });
    });

    test('BL1 rule 8: a web plan shows its live card (brand, last four, expiry), no store link', async () => {
      const id = await member();
      await subscription(id);
      await owner`INSERT INTO payment_methods (user_id, provider, provider_token_ref, card_brand,
                                             card_last4, exp_month, exp_year, removed_at)
                VALUES (${id}, 'flutterwave', ${`tok_removed_${run}`}, 'mastercard', '1111', 1, 2027, now()),
                       (${id}, 'flutterwave', ${`tok_live_${run}`}, 'visa', '4242', 8, 2028, NULL)`;
      const billing = await store.billing(id);
      expect(billing).toMatchObject({
        banner: 'active',
        subscription: { plan: 'gold', status: 'active', billed_via: 'flutterwave' },
        payment_method: { brand: 'visa', last4: '4242', exp_month: 8, exp_year: 2028 },
        store_manage_url: null,
      });
      // Rule 19: no card token, no vendor reference in the answer.
      expect(JSON.stringify(billing)).not.toMatch(/tok_|sub_vendor_/);
    });

    test("BL1 rule 8: a store plan has no card and the store's own subscription page", async () => {
      const id = await member();
      await subscription(id, { provider: 'app_store', plan: 'premium' });
      const billing = await store.billing(id);
      expect(billing).toMatchObject({
        subscription: { plan: 'premium', billed_via: 'app_store' },
        payment_method: null,
        store_manage_url: 'https://apps.apple.com/account/subscriptions',
      });
    });

    test('BL1: each banner from the subscription as stored', async () => {
      const cases: [Parameters<typeof subscription>[1], string][] = [
        [{ status: 'on_hold', provider: 'google_play' }, 'on_hold'],
        [{ status: 'grace', grace: true }, 'grace'],
        [{ status: 'trialing', trial: true, plan: 'premium' }, 'trial'],
        [{ cancel: true }, 'cancelled_ends_soon'],
        [{ status: 'cancelled', cancel: true }, 'cancelled_ends_soon'],
        [{ scheduled: 'premium' }, 'switching_down'],
        // P-1285: a web downgrade as billing.sync stores it (Gold ending, Premium scheduled).
        [{ cancel: true, scheduled: 'premium' }, 'switching_down'],
      ];
      for (const [over, banner] of cases) {
        const id = await member();
        await subscription(id, over);
        expect(await store.billing(id)).toMatchObject({ banner });
      }
    });

    test("BL1: the member's trial, newest first", async () => {
      const id = await member();
      const start = new Date(Date.now() - DAY);
      await owner`INSERT INTO trials (user_id, identity_key_hash, provider, started_at, ends_at)
                VALUES (${id}, decode(md5(${id}) || md5(${run}), 'hex'), 'app_store', ${start},
                        ${new Date(start.getTime() + 3 * DAY)})`;
      expect(await store.billing(id)).toMatchObject({
        trial: {
          started_at: start.toISOString(),
          ends_at: new Date(start.getTime() + 3 * DAY).toISOString(),
          converted_at: null,
          cancelled_at: null,
        },
      });
    });

    test('P-1245: BL1 stays readable with a live restriction, and while suspended', async () => {
      // TRX-1019 (plan §6): billing screens stay readable for restricted and suspended members.
      const id = await member();
      await owner`INSERT INTO account_restrictions (user_id, kind, source, reason_code)
                VALUES (${id}, 'restricted', 'moderator', 'synthetic_test')`;
      expect(await store.billing(id)).toMatchObject({ plan: 'free', subscription: null });
      const away = await member();
      await owner`UPDATE users SET status = 'suspended'::account_status_t WHERE id = ${away}`;
      expect(await store.billing(away)).toMatchObject({ plan: 'free', subscription: null });
    });

    test('BL2: own rows newest first with their receipts; keyset pages; no vendor ids', async () => {
      const id = await member();
      const other = await member();
      const base = Date.now() - 40 * DAY;
      const mine: string[] = [];
      for (let i = 0; i < 26; i += 1) {
        const p = await payment(
          id,
          new Date(base + i * DAY),
          i === 25 ? { invoice: 'rendered' } : {},
        );
        mine.unshift(p.transaction);
      }
      await payment(other, new Date(base + 30 * DAY));
      const first = await store.history(id, { limit: 25 });
      expect(first.items.map((row) => row.id)).toEqual(mine.slice(0, 25));
      expect(first.has_more).toBe(true);
      expect(first.items[0]).toMatchObject({
        kind: 'renewal',
        status: 'succeeded',
        product: 'gold_monthly',
        billed_via: 'flutterwave',
        amount_usd_cents: 975,
        card_last4: '4242',
        invoice_number: expect.stringMatching(/^1MM-2026-R/),
      });
      const second = await store.history(id, { limit: 25, cursor: first.next_cursor! });
      expect(second.items.map((row) => row.id)).toEqual(mine.slice(25));
      expect(second.has_more).toBe(false);
      expect(JSON.stringify([first, second])).not.toMatch(/txn_vendor_|inv_vendor_|invoices\//);
    });

    test('P-1331 (TRX-030, GAP-STD15-02): a charged amount comes pre-formatted; none, null', async () => {
      const id = await member();
      const plain = await payment(id, new Date(Date.now() - 2 * DAY));
      const local = await payment(id, new Date(Date.now() - DAY));
      await owner`
        UPDATE transactions SET charged_amount_minor = 1462500, charged_currency = 'NGN'
         WHERE id = ${local.transaction}::uuid`;
      const items = (await store.history(id, { limit: 25 })).items;
      expect(items.map((r) => [r.id, r.charged_display])).toEqual([
        [local.transaction, '14,625.00 NGN'],
        [plain.transaction, null],
      ]);
    });

    test('GAP-MOD10-35: sandbox rows show outside production only', async () => {
      const id = await member();
      const live = await payment(id, new Date(Date.now() - 2 * DAY));
      const sandbox = await payment(id, new Date(Date.now() - DAY), { environment: 'sandbox' });
      expect((await store.history(id, { limit: 25 })).items.map((r) => r.id)).toEqual([
        sandbox.transaction,
        live.transaction,
      ]);
      expect((await production.history(id, { limit: 25 })).items.map((r) => r.id)).toEqual([
        live.transaction,
      ]);
    });

    test('GAP-MOD10-35: in production a sandbox subscription, trial or receipt is not shown', async () => {
      const id = await member();
      const sub = await subscription(id, { provider: 'app_store', environment: 'sandbox' });
      const start = new Date(Date.now() - DAY);
      await owner`INSERT INTO trials (user_id, identity_key_hash, provider, subscription_id, started_at, ends_at)
                VALUES (${id}, decode(md5(${id}) || md5(${run}), 'hex'), 'app_store', ${sub}::uuid,
                        ${start}, ${new Date(start.getTime() + 3 * DAY)})`;
      const receipt = await payment(id, new Date(Date.now() - DAY), {
        environment: 'sandbox',
        invoice: 'rendered',
      });
      expect(await production.billing(id)).toMatchObject({
        banner: 'none',
        subscription: null,
        trial: null,
        store_manage_url: null,
      });
      expect(await production.invoiceKey(id, receipt.invoice!)).toBe('not_found');
      expect(await store.billing(id)).toMatchObject({
        subscription: { billed_via: 'app_store', status: 'active' },
        trial: { started_at: start.toISOString() },
      });
      expect(await store.invoiceKey(id, receipt.invoice!)).toEqual({ key: expect.any(String) });
    });

    test('GAP-MOD10-33: a member reads only their own billing rows, and none without a context', async () => {
      const a = await member();
      const b = await member();
      await subscription(b);
      await payment(b, new Date(), { invoice: 'unrendered' });
      for (const table of ['subscriptions', 'transactions', 'invoices']) {
        const q = sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE user_id = ${b}::uuid`;
        expect(await asMember(a, q)).toEqual([{ n: 0 }]);
        expect(await asMember(b, q)).toEqual([{ n: 1 }]);
        expect(await asMember(null, q)).toEqual([{ n: 0 }]);
      }
      expect(await store.history(a, { limit: 25 })).toMatchObject({ items: [] });
      expect(await store.billing(a)).toMatchObject({ subscription: null });
    });

    test('GAP-MOD10-33: the member API reads no vendor reference and writes no billing row', async () => {
      const id = await member();
      for (const query of [
        sql`SELECT provider_subscription_id FROM subscriptions`,
        sql`SELECT provider_transaction_id FROM transactions`,
        sql`SELECT pdf_storage_key FROM invoices`,
        sql`SELECT provider_invoice_id FROM invoices`,
        sql`SELECT provider_token_ref FROM payment_methods`,
        sql`SELECT identity_key_hash FROM trials`,
        sql`SELECT details FROM subscription_events`,
        sql`SELECT id FROM billing_customers`,
      ]) {
        expect(await asMember(id, query)).toBe('42501');
      }
      const p = await price('gold_monthly', 'flutterwave');
      expect(
        await asMember(
          id,
          sql`INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                      idempotency_key, kind, status, amount_usd_cents, payment_method)
            VALUES (${id}::uuid, ${p.product_id}, ${p.id}::uuid, 'flutterwave', ${`x_${run}`},
                    ${`x_${run}`}, 'purchase', 'succeeded', 1, 'card')`,
        ),
      ).toBe('42501');
    });

    test('P-1000 restore: deduped only while one is pending; after it runs, a new tap records a fresh event', async () => {
      const id = await member();
      const at = new Date('2026-12-14T15:05:00Z');
      const clocked = createMemberBillingStore(database, {
        environments: ['production', 'sandbox'],
        now: () => at,
      });
      const hour = Math.floor(at.getTime() / 3_600_000);
      const base = `restore:${id}:${hour}`;
      const events = async () =>
        (
          await owner<{ event_id: string; status: string }[]>`
            SELECT event_id, status FROM webhook_events
             WHERE provider = 'revenuecat' AND event_id LIKE ${`restore:${id}:%`} ORDER BY event_id`
        ).map((r) => ({ ...r }));
      expect(await clocked.requestRestore(id)).toMatchObject({ recorded: true });
      // billing.sync has re-read the member: the same hour's next tap is recorded afresh.
      await owner`UPDATE webhook_events SET status = 'processed' WHERE event_id = ${base}`;
      expect(await clocked.requestRestore(id)).toMatchObject({ recorded: true });
      // That one is still waiting: a third tap is covered by its re-read.
      expect(await clocked.requestRestore(id)).toMatchObject({ recorded: false });
      expect(await events()).toEqual([
        { event_id: base, status: 'processed' },
        { event_id: `${base}:2`, status: 'received' },
      ]);
      // Two taps at once with none pending: one event (the unique event id decides).
      await owner`UPDATE webhook_events SET status = 'processed' WHERE event_id = ${`${base}:2`}`;
      const both = await Promise.all([clocked.requestRestore(id), clocked.requestRestore(id)]);
      expect(both.filter((r) => r.recorded).length).toBe(1);
      expect((await events()).map((e) => e.event_id)).toEqual([base, `${base}:2`, `${base}:3`]);
    });

    test('P-0511 restore: one row per member per hour for billing.sync; P-1245: a restricted member records one too', async () => {
      const id = await member();
      let at = new Date('2026-12-14T12:10:00Z');
      const clocked = createMemberBillingStore(database, {
        environments: ['production', 'sandbox'],
        now: () => at,
      });
      expect(await clocked.requestRestore(id)).toMatchObject({
        billing: { plan: 'free', banner: 'none' },
        recorded: true,
      });
      // The same clock hour: answered, not recorded again, so not run again.
      at = new Date('2026-12-14T12:50:00Z');
      expect(await clocked.requestRestore(id)).toMatchObject({ recorded: false });
      at = new Date('2026-12-14T13:01:00Z');
      expect(await clocked.requestRestore(id)).toMatchObject({ recorded: true });
      const rows = await owner<
        { event_id: string; event_type: string; signed: boolean; status: string; user: string }[]
      >`SELECT event_id, event_type, signature_valid AS signed, status,
               payload #>> '{event,app_user_id}' AS user
          FROM webhook_events WHERE provider = 'revenuecat' AND event_id LIKE ${`restore:${id}:%`}
         ORDER BY event_id`;
      const hour = Math.floor(Date.parse('2026-12-14T12:00:00Z') / 3_600_000);
      expect(rows.map((r) => ({ ...r }))).toEqual([
        {
          event_id: `restore:${id}:${hour}`,
          event_type: 'RESTORE',
          signed: true,
          status: 'received',
          user: id,
        },
        {
          event_id: `restore:${id}:${hour + 1}`,
          event_type: 'RESTORE',
          signed: true,
          status: 'received',
          user: id,
        },
      ]);

      const held = await member();
      await owner`INSERT INTO account_restrictions (user_id, kind, source, reason_code)
                VALUES (${held}, 'restricted', 'moderator', 'synthetic_test')`;
      expect(await clocked.requestRestore(held)).toMatchObject({ recorded: true });
      const [one] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM webhook_events WHERE event_id LIKE ${`restore:${held}:%`}`;
      expect(one!.n).toBe(1);
    });

    test("BL2 PDF: the member's own key; 404 for another's, an erased member's too; null unrendered", async () => {
      const a = await member();
      const b = await member();
      const erased = await member('deleted');
      const rendered = await payment(a, new Date(), { invoice: 'rendered' });
      const unrendered = await payment(a, new Date(), { invoice: 'unrendered' });
      const others = await payment(b, new Date(), { invoice: 'rendered' });
      const erasedOnes = await payment(erased, new Date(), { invoice: 'rendered' });
      expect(await store.invoiceKey(a, rendered.invoice!)).toEqual({
        key: expect.stringMatching(new RegExp(`^invoices/${run}/`)),
      });
      expect(await store.invoiceKey(a, unrendered.invoice!)).toEqual({ key: null });
      expect(await store.invoiceKey(a, others.invoice!)).toBe('not_found');
      expect(await store.invoiceKey(a, erasedOnes.invoice!)).toBe('not_found');
      expect(await store.invoiceKey(b, erasedOnes.invoice!)).toBe('not_found');
      expect(await store.invoiceKey(a, crypto.randomUUID())).toBe('not_found');
      // The function itself: NULL for another member's invoice, refused with no member context.
      expect(
        await asMember(a, sql`SELECT invoice_pdf_key(${others.invoice}::uuid) AS key`),
      ).toEqual([{ key: null }]);
      expect(await asMember(null, sql`SELECT invoice_pdf_key(${others.invoice}::uuid)`)).toBe(
        '42501',
      );
    });

    test('MOD-06 sandbox purchase: only the member, only their own application, once, never in production', async () => {
      const a = await member();
      const b = await member();
      const application = async (id: string) =>
        (
          await owner<{ id: string }[]>`
          INSERT INTO badge_applications (user_id) VALUES (${id}) RETURNING id::text AS id`
        )[0]!.id;
      const mine = await application(a);
      const theirs = await application(b);
      const buy = (as: string | null, user: string, app: string) =>
        asMember(
          as,
          sql`SELECT transaction_id::text AS id, provider::text AS provider
              FROM record_sandbox_badge_purchase(${user}::uuid, ${app}::uuid)`,
        );
      const first = (await buy(a, a, mine)) as { id: string; provider: string }[];
      expect(first).toEqual([{ id: expect.any(String), provider: 'app_store' }]);
      // A repeat returns the same row and writes no second one.
      expect(await buy(a, a, mine)).toEqual(first);
      const rows = await owner<{ environment: string; kind: string; key: string }[]>`
      SELECT environment, kind::text AS kind, idempotency_key AS key
        FROM transactions WHERE user_id = ${a}`;
      expect([...rows]).toEqual([
        { environment: 'sandbox', kind: 'purchase', key: `badge_sandbox:${mine}` },
      ]);
      // Another member's application, another member, no member context: refused, nothing written.
      expect(await buy(a, a, theirs)).toBe('42501');
      expect(await buy(a, b, theirs)).toBe('42501');
      expect(await buy(null, b, theirs)).toBe('42501');
      const [none] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM transactions WHERE user_id = ${b}`;
      expect(none!.n).toBe(0);
      // Production refuses even the member's own application.
      const inProduction = await withMemberTx(database, a, async (tx) => {
        await tx.execute(sql`SELECT set_config('app.env', 'production', true)`);
        await tx.execute(
          sql`SELECT * FROM record_sandbox_badge_purchase(${a}::uuid, ${mine}::uuid)`,
        );
        return 'ok';
      }).catch((error: unknown) => {
        const e = error as { code?: string; cause?: { code?: string } };
        return e.cause?.code ?? e.code;
      });
      expect(inProduction).toBe('42501');
    });
  },
);
