import { createDatabase, type Database } from '@1minitman/db';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { createAdminConsentReceiptReads, createConsentReceiptStore } from '.';

// Consent receipts on PostgreSQL (MOD-16-API-06, P-0706; TRX-484; rule 24; coordinator rulings
// of 21 Dec 2026): the member API login records a receipt (never an IP or a user agent: the table
// has no such column), GPC turns marketing off, the first write wins, only versions a published
// cookie policy has had pass, and the admin login lists them newest first. The cookie policy
// versions are this run's own, removed after; receipts are append-only and stay (their ids are
// random and the list is filtered by this run's versions).

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

const major = 10_000 + Math.floor(Math.random() * 89_999);
const CURRENT = `${major}.1`;
const OLDER = `${major}.0`;
const IN_REVIEW = `${major}.2`;
const DRAFT = `${major}.3`;
/** Approved, with a past `published_at`: only the status refuses it. */
const APPROVED = `${major}.4`;
/** Published, but `published_at` still ahead: only the time refuses it. */
const NOT_YET = `${major}.5`;

describe.skipIf(!memberUrl || !adminUrl || !ownerUrl)('consent receipts on PostgreSQL', () => {
  let member: Database;
  let admin: Database;
  let owner: postgres.Sql;

  beforeAll(async () => {
    member = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 2 });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    // Inserted as the workflow would have left them (the content workflow trigger is for the
    // admin console's edits, as in member-setup.integration.test.ts).
    const doc = (version: string, status: string, publishedDaysAgo: number | null) =>
      owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          INSERT INTO legal_documents (kind, version, locale, title, short_version_md, body_md,
                                       status, published_at, archived_at, approved_by)
          VALUES ('cookies', ${version}, 'en', 'Cookie policy', 'Short.', 'Body.',
                  ${status}::content_status_t,
                  CASE WHEN ${publishedDaysAgo}::int IS NOT NULL
                       THEN now() - make_interval(days => ${publishedDaysAgo}::int) END,
                  CASE WHEN ${status} = 'archived' THEN now() END,
                  CASE WHEN ${status} = 'approved' THEN ${crypto.randomUUID()}::uuid END)`;
      });
    await doc(OLDER, 'archived', 30);
    await doc(CURRENT, 'published', 1);
    await doc(IN_REVIEW, 'in_review', null);
    await doc(DRAFT, 'draft', null);
    await doc(APPROVED, 'approved', 2);
    await doc(NOT_YET, 'published', -2);
  });
  afterAll(async () => {
    await owner`DELETE FROM legal_documents WHERE kind = 'cookies'
                 AND version IN (${CURRENT}, ${OLDER}, ${IN_REVIEW}, ${DRAFT}, ${APPROVED},
                                 ${NOT_YET})`;
    await owner.end();
    await member.close();
    await admin.close();
  });

  const store = () => createConsentReceiptStore(member);
  const receipt = (over: Record<string, unknown> = {}) => ({
    receiptId: crypto.randomUUID(),
    choices: { analytics: true, marketing: true },
    policyVersion: CURRENT,
    gpc: false,
    locale: 'en',
    ...over,
  });
  const stored = async (id: string) => [
    ...(await owner<{ choices: unknown; policy_version: string; gpc: boolean; locale: string }[]>`
      SELECT choices, policy_version, gpc, locale::text AS locale
        FROM consent_receipts WHERE receipt_id = ${id}::uuid`),
  ];

  test('rule 24: a receipt: the choices, version, GPC and locale as sent, and nothing about the visitor', async () => {
    const input = receipt({ locale: 'pcm', choices: { analytics: false, marketing: true } });
    expect(await store().record(input)).toBe('recorded');
    expect(await stored(input.receiptId)).toEqual([
      {
        choices: { analytics: false, marketing: true },
        policy_version: CURRENT,
        gpc: false,
        locale: 'pcm',
      },
    ]);
    const columns = await owner<{ name: string }[]>`
      SELECT column_name AS name FROM information_schema.columns
       WHERE table_name = 'consent_receipts' ORDER BY column_name`;
    expect(columns.map((c) => c.name)).toEqual([
      'choices',
      'created_at',
      'gpc',
      'locale',
      'policy_version',
      'receipt_id',
      'retention_until',
    ]);
  });

  test('rule 24, GPC: marketing stored off whatever was sent; analytics kept', async () => {
    const input = receipt({ gpc: true });
    expect(await store().record(input)).toBe('recorded');
    const [row] = await stored(input.receiptId);
    expect(row).toMatchObject({ choices: { analytics: true, marketing: false }, gpc: true });
  });

  test('the first write wins: the same id again stores nothing and is answered the same way', async () => {
    const input = receipt({ choices: { analytics: false, marketing: false } });
    expect(await store().record(input)).toBe('recorded');
    expect(await store().record({ ...input, choices: { analytics: true, marketing: true } })).toBe(
      'already_recorded',
    );
    const rows = await stored(input.receiptId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.choices).toEqual({ analytics: false, marketing: false });
  });

  test('versions: an earlier published one passes; in review, draft, approved with a past published_at, published from tomorrow and unknown ones store nothing', async () => {
    const older = receipt({ policyVersion: OLDER });
    expect(await store().record(older)).toBe('recorded');
    for (const policyVersion of [IN_REVIEW, DRAFT, APPROVED, NOT_YET, `${major}.9`]) {
      const input = receipt({ policyVersion });
      expect(await store().record(input)).toBe('unknown_version');
      expect(await stored(input.receiptId)).toHaveLength(0);
    }
  });

  test('the admin list: newest first, filtered, paged by cursor, with no visitor data', async () => {
    const reads = createAdminConsentReceiptReads(admin);
    const ids: string[] = [];
    for (const gpc of [false, true, false]) {
      const input = receipt({ policyVersion: OLDER, gpc, locale: 'fr' });
      await store().record(input);
      ids.push(input.receiptId);
      await Bun.sleep(5);
    }
    const all = (await reads.list({ limit: 10, policyVersion: OLDER, locale: 'fr' })) as {
      items: { receipt_id: string; gpc: boolean }[];
      next_cursor: string | null;
    };
    expect(all.items.map((x) => x.receipt_id)).toEqual([...ids].reverse());
    expect(Object.keys(all.items[0]!).sort()).toEqual([
      'choices',
      'created_at',
      'gpc',
      'locale',
      'policy_version',
      'receipt_id',
    ]);
    const gpcOnly = (await reads.list({ limit: 10, policyVersion: OLDER, gpc: true })) as {
      items: { receipt_id: string }[];
    };
    expect(gpcOnly.items.map((x) => x.receipt_id)).toEqual([ids[1]!]);

    type Page = { items: { receipt_id: string }[]; next_cursor: string | null };
    const first = (await reads.list({ limit: 2, policyVersion: OLDER, locale: 'fr' })) as Page;
    expect(first.items.map((x) => x.receipt_id)).toEqual([ids[2]!, ids[1]!]);
    const second = (await reads.list({
      limit: 2,
      policyVersion: OLDER,
      locale: 'fr',
      cursor: first.next_cursor!,
    })) as Page;
    expect(second.items.map((x) => x.receipt_id)).toEqual([ids[0]!]);
    expect(second.next_cursor).toBeNull();
  });

  test('P-1494: one receipt by its exact id, 0 or 1 rows; the other filters still apply', async () => {
    const reads = createAdminConsentReceiptReads(admin);
    const quoted = receipt({ policyVersion: OLDER, gpc: true, locale: 'pcm' });
    const other = receipt({ policyVersion: OLDER, locale: 'pcm' });
    await store().record(quoted);
    await store().record(other);
    type Page = { items: { receipt_id: string; gpc: boolean }[]; next_cursor: string | null };
    const found = (await reads.list({ limit: 10, receiptId: quoted.receiptId })) as Page;
    expect(found.items.map((x) => x.receipt_id)).toEqual([quoted.receiptId]);
    expect(found.items[0]!.gpc).toBe(true);
    expect(found.next_cursor).toBeNull();
    const none = (await reads.list({ limit: 10, receiptId: crypto.randomUUID() })) as Page;
    expect(none.items).toEqual([]);
    expect(none.next_cursor).toBeNull();
    // With a filter it does not meet: nothing.
    const clash = (await reads.list({
      limit: 10,
      receiptId: quoted.receiptId,
      gpc: false,
    })) as Page;
    expect(clash.items).toEqual([]);
  });
});
