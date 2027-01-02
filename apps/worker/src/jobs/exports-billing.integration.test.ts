import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import type { ExportStorage } from '../exports/settings';
import { billingColumns, REVENUE_COLUMNS } from '../exports/billing-file';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { createExportsAdminBuild } from './exports-admin-build';

// P-0529 (MOD-10-API-10d, TRX-311): A19 billing and A23 revenue exports built by
// exports.admin.build as app_worker, against the local S3 stand-in. The ledger rows sit in March
// 2001, a range no other suite writes. The job claims among this file's exports only (`onlyIds`,
// P-1460): claiming the oldest first, it would otherwise take another suite's, dated earlier.
const ready = databaseTestsReady && Boolean(migrationUrl);
const QUEUED_AT = new Date('2000-01-02T00:00:00Z');
const RANGE = { from: '2001-03-01', to: '2001-03-31' };
const NAME = 'Wrkfiveninename';

describe.skipIf(!ready)('billing and revenue exports', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const s3 = startLocalS3();
  const storage = (): ExportStorage => ({
    ok: true,
    target: {
      endpoint: s3.endpoint,
      credentials: { ...s3.credentials, region: 'auto' },
      bucket: 'exports',
    },
  });
  const run = crypto.randomUUID().slice(0, 8);
  const email = `p529-${run}@example.invalid`;
  let adminId = '';
  let memberId = '';
  let n = 0;
  const txns: string[] = [];

  /** This file's exports: the job claims among them only (P-1460). */
  const exportIds: string[] = [];
  const queue = async (module: string, kind: string, filters: Record<string, unknown>) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO admin_exports
        (requested_by, permission_key, module, kind, format, filters, created_at)
      VALUES (${adminId}, 'billing.export', ${module}, ${kind}, 'csv',
              ${owner.json(filters as postgres.JSONValue)}, ${QUEUED_AT})
      RETURNING id`;
    exportIds.push(row!.id);
    return row!.id;
  };
  const exportRow = async (id: string) => {
    const [row] = await owner<
      {
        status: string;
        row_count: string | null;
        storage_key: string | null;
        error: string | null;
      }[]
    >`SELECT status, row_count::text, storage_key, error FROM admin_exports WHERE id = ${id}`;
    return row!;
  };
  const build = () =>
    createExportsAdminBuild({ storage, batchRows: 2, onlyIds: [...exportIds] }).handle(
      {},
      { database: worker, logger: recordingLogger() },
    );
  const fileOf = (key: string) => {
    const object = s3.objects.get(`exports/${key}`)!;
    return new TextDecoder().decode(object.body).split('\r\n').filter(Boolean);
  };
  const payment = async (at: string, over: { kind?: string; failure?: string } = {}) => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                failure_code, environment, occurred_at)
      SELECT ${memberId}, p.product_id, p.id, p.provider, ${`p529-${run}-${n}`},
             ${`p529k-${run}-${n}`}, ${over.kind ?? 'purchase'}::transaction_kind_t, 'succeeded',
             975, 'card', ${over.failure ?? null}, 'sandbox', ${at}::timestamptz
        FROM prices p JOIN products pr ON pr.id = p.product_id
       WHERE pr.code = 'gold_monthly' AND p.provider = 'flutterwave'
       ORDER BY p.version DESC LIMIT 1
      RETURNING id`;
    txns.push(row!.id);
    return row!.id;
  };

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    await owner`DELETE FROM admin_exports WHERE created_at = ${QUEUED_AT}`;
    const [admin] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name)
      VALUES (${`p529-admin-${run}@example.test`}, 'Export Test', 'Export Test') RETURNING id`;
    adminId = admin!.id;
    const [member] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${email}, ${NAME}, 'active', 10) RETURNING id`;
    memberId = member!.id;
    // Three in range, two of them at the same instant (the keyset breaks the tie on id), with a
    // failure code that a spreadsheet would run as a formula; one just after the range and one just before it.
    const first = await payment('2001-03-02T10:00:00Z');
    await payment('2001-03-15T12:00:00Z', { failure: '=HYPERLINK("http://x.invalid")' });
    await payment('2001-03-15T12:00:00Z', { kind: 'refund' });
    await payment('2001-04-01T00:00:00Z');
    // And one the second before the range starts.
    await payment('2001-02-28T23:59:59Z');
    await owner`
      INSERT INTO invoices (user_id, transaction_id, number, line_description, subtotal_usd_cents,
                            total_usd_cents, billed_via, issued_at)
      VALUES (${memberId}, ${first}, ${`1MM-2001-R${String(Date.now()).slice(-7)}`},
              'Gold, one month', 975, 975, 'flutterwave', '2001-03-02T10:00:01Z')`;
    await owner`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end, created_at)
      SELECT ${memberId}, 'gold', p.id, p.provider, ${`p529s-${run}`}, 'active',
             '2001-03-02T10:00:00Z', '2001-04-02T10:00:00Z', '2001-03-02T10:00:00Z'
        FROM prices p JOIN products pr ON pr.id = p.product_id
       WHERE pr.code = 'gold_monthly' AND p.provider = 'flutterwave'
       ORDER BY p.version DESC LIMIT 1`;
  });
  afterAll(async () => {
    await owner`DELETE FROM admin_notifications WHERE admin_id = ${adminId}`;
    await owner`DELETE FROM admin_exports WHERE requested_by = ${adminId}`;
    await owner`DELETE FROM invoices WHERE user_id = ${memberId}`;
    await owner`DELETE FROM transactions WHERE user_id = ${memberId}`;
    await owner`DELETE FROM subscriptions WHERE user_id = ${memberId}`;
    await owner`DELETE FROM users WHERE id = ${memberId}`;
    await owner`DELETE FROM admin_users WHERE id = ${adminId}`;
    await Promise.all([owner.end(), worker.close(), s3.stop()]);
  });
  beforeEach(() => s3.objects.clear());

  test('A19 transactions: the range only, every batch, user ids only, formulas guarded', async () => {
    const id = await queue('A19', 'billing_transactions', RANGE);
    await build();
    expect(await exportRow(id)).toMatchObject({
      status: 'ready',
      row_count: '3',
      storage_key: `billing/${id}.csv`,
      error: null,
    });
    const [head, ...lines] = fileOf(`billing/${id}.csv`);
    expect(head).toBe(billingColumns('transactions').join(','));
    expect(lines).toHaveLength(3);
    // Oldest first, and the two at the same instant both there (batches of two).
    expect(lines.map((line) => line.split(',')[0]).sort()).toEqual([...txns.slice(0, 3)].sort());
    expect(lines[0]!.split(',')[0]).toBe(txns[0]);
    for (const line of lines) expect(line.split(',')[1]).toBe(memberId);
    const text = lines.join('\n');
    // Never who the member is: no email or name.
    expect(text).not.toContain(email);
    expect(text).not.toContain(NAME);
    // A formula is written as text; a whole number as itself.
    expect(text).toContain(`"'=HYPERLINK(""http://x.invalid"")"`);
    expect(lines[0]!.split(',')).toContain('975');
    expect(text).toContain('2001-03-15T12:00:00.000000Z');
    expect(text).not.toContain('2001-04-01');
    expect(text).not.toContain('2001-02-28');
  });

  test('A19 subscriptions and invoices: the same file shape, no member detail', async () => {
    const subs = await queue('A19', 'billing_subscriptions', RANGE);
    const invoices = await queue('A19', 'billing_invoices', RANGE);
    await build();
    await build();
    for (const [id, table] of [
      [subs, 'subscriptions'],
      [invoices, 'invoices'],
    ] as const) {
      expect(await exportRow(id)).toMatchObject({ status: 'ready', row_count: '1' });
      const [head, line] = fileOf(`billing/${id}.csv`);
      expect(head).toBe(billingColumns(table).join(','));
      expect(line).toContain(memberId);
      expect(line).not.toContain(email);
      expect(line).not.toContain(NAME);
    }
  });

  test('rule 16: A23 revenue: daily totals in US cents only, never a member row; the production view leaves sandbox out', async () => {
    const id = await queue('A23', 'revenue_daily', { ...RANGE, include_sandbox: true });
    await build();
    expect(await exportRow(id)).toMatchObject({
      status: 'ready',
      storage_key: `revenue/${id}.csv`,
    });
    const [head, ...lines] = fileOf(`revenue/${id}.csv`);
    expect(head).toBe(REVENUE_COLUMNS.join(','));
    expect(lines).toContain('2001-03-02,flutterwave,gold_monthly,ZZ,1,975,0');
    expect(lines).toContain('2001-03-15,flutterwave,gold_monthly,ZZ,1,975,975');
    expect(lines.join('\n')).not.toContain(memberId);
    // The production view holds nothing for 2001: a header-only file.
    const view = await queue('A23', 'revenue_daily', RANGE);
    await build();
    expect(await exportRow(view)).toMatchObject({ status: 'ready', row_count: '0' });
  });

  test('a stored billing or revenue request that does not hold fails instead of building', async () => {
    const cases = [
      [await queue('A19', 'billing_webhooks', RANGE), 'invalid_request:kind'],
      // A19's kinds carry their prefix: a bare table name is not one.
      [await queue('A19', 'transactions', RANGE), 'invalid_request:kind'],
      [
        await queue('A19', 'billing_transactions', { from: '2001-03-31', to: '2001-03-01' }),
        'invalid_request:range',
      ],
      [
        await queue('A19', 'billing_invoices', { from: '2000-01-01', to: '2001-03-31' }),
        'invalid_request:range',
      ],
      [
        await queue('A23', 'revenue_daily', { ...RANGE, include_sandbox: 'yes' }),
        'invalid_request:filters',
      ],
    ] as const;
    for (let i = 0; i < cases.length; i += 1) await build();
    for (const [id, error] of cases) {
      expect(await exportRow(id)).toMatchObject({ status: 'failed', error, storage_key: null });
    }
    expect(s3.objects.size).toBe(0);
  });
});
