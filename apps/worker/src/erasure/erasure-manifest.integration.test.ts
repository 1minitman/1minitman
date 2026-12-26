import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl } from '../platform/test-database';
import {
  ERASED_BY_ADDRESS,
  ERASURE_EXCEPTIONS,
  ERASURE_MANIFEST,
  NOT_MEMBER_COLUMNS,
  NOT_MEMBER_PERSONAL,
  TOMBSTONE_RULED,
  unsignedCounselRows,
} from './manifest';

// The erasure manifest is complete (MOD-16-WRK-02, P-0692; DB-06 §6.4's recommendation; MOD-16
// §11): every foreign key to `users` in the migrated schema has a manifest row, and every row names
// a key that exists. The list comes from the catalogue, never from memory: a new table that refers
// to a member fails here until its row is added (and reviewed with the owner and counsel).

/** Column names that may hold a member's id: wide on purpose (a false find only needs a reason). */
const MEMBER_ID_NAME =
  '(user|member|sender|author|actor|owner|caller|callee|recipient|reporter|blocker|blocked|inviter|invitee|target|subject|voter|participant|redeemed_by|created_by|ended_by|liker|viewer|^user_a|^user_b|other)';

/** Column names that may hold personal data without being a member id (P-1059). */
const PERSONAL_NAME =
  '(email|phone|e164|identifier|(^|_)ip($|_)|full_name|first_name|last_name|display_name|^name$|nickname|address|payload|note|message|body|caption|transcript|fingerprint|device|user_agent|location)';

describe.skipIf(!databaseTestsReady || !migrationUrl)('the erasure manifest', () => {
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  afterAll(async () => {
    await owner.end();
  });

  test('every foreign key to users has a row, and every row names a key that exists', async () => {
    const keys = await owner<{ ref: string }[]>`
      SELECT DISTINCT c.conrelid::regclass::text || '.' || a.attname AS ref
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
        LEFT JOIN pg_inherits i ON i.inhrelid = c.conrelid
       WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass AND i.inhrelid IS NULL
       ORDER BY 1`;
    const inSchema = new Set(keys.map((k) => k.ref));
    const inManifest = new Set(
      ERASURE_MANIFEST.flatMap((row) => row.columns.map((column) => `${row.table}.${column}`)),
    );
    expect([...inSchema].filter((ref) => !inManifest.has(ref))).toEqual([]);
    expect([...inManifest].filter((ref) => !inSchema.has(ref))).toEqual([]);
  });

  // P-0697 (review of #673): ids with no foreign key are found by name. The sweep is deliberately
  // wide; a column it finds is either a manifest row's `unkeyed` column or listed, with its reason,
  // in NOT_MEMBER_COLUMNS.
  test('every unkeyed column named like a member id has a row or a reason, and every row names one that exists', async () => {
    const found = await owner<{ ref: string }[]>`
      SELECT c.relname || '.' || a.attname AS ref
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
         AND a.attnum > 0 AND NOT a.attisdropped
         AND a.atttypid IN ('uuid'::regtype, 'uuid[]'::regtype)
         AND a.attname ~ ${MEMBER_ID_NAME}
         AND NOT EXISTS (SELECT 1 FROM pg_constraint k
                          WHERE k.conrelid = c.oid AND k.contype = 'f' AND a.attnum = ANY (k.conkey))
       ORDER BY 1`;
    const inSchema = new Set(found.map((f) => f.ref));
    const inManifest = new Set(
      ERASURE_MANIFEST.flatMap((row) => (row.unkeyed ?? []).map((c) => `${row.table}.${c}`)),
    );
    const reasoned = new Set(Object.keys(NOT_MEMBER_COLUMNS));
    expect([...inSchema].filter((ref) => !inManifest.has(ref) && !reasoned.has(ref))).toEqual([]);
    expect([...inManifest, ...reasoned].filter((ref) => !inSchema.has(ref))).toEqual([]);
  });

  // P-1059 (TRX-835; P-1057 E1): personal data held without a member id (by an address, a phone
  // number, an identifier, an internet address, free text or a payload) is found by its column
  // name and type. Every such table is in the manifest, erased by address, a recorded exception
  // with its reason, or holds no member's data (with its reason). No list may name a table twice
  // or one the sweep no longer finds.
  test("every table holding personal data without a member id is erased, excepted with a reason, or not a member's", async () => {
    const found = await owner<{ table: string }[]>`
      SELECT DISTINCT c.relname AS table
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
         AND a.attnum > 0 AND NOT a.attisdropped
         AND a.atttypid IN ('text'::regtype, 'citext'::regtype, 'bytea'::regtype, 'inet'::regtype,
                            'cidr'::regtype, 'jsonb'::regtype, 'e164'::regtype, 'sha256_hash'::regtype)
         AND a.attname ~ ${PERSONAL_NAME}
       ORDER BY 1`;
    const inSchema = new Set(found.map((f) => f.table));
    const manifest = new Set(ERASURE_MANIFEST.map((row) => row.table));
    const lists = [ERASED_BY_ADDRESS, ERASURE_EXCEPTIONS, NOT_MEMBER_PERSONAL];
    const listed = lists.flatMap((list) => Object.keys(list));
    const unclassified = [...inSchema].filter(
      (table) => !manifest.has(table) && !listed.includes(table),
    );
    expect(unclassified).toEqual([]);
    // No table in two places.
    expect(listed.filter((table, i) => listed.indexOf(table) !== i || manifest.has(table))).toEqual(
      [],
    );
    // Nothing stale: each listed table still holds such a column (the queue's table is outside
    // the public schema, made by pg-boss at run time).
    expect(listed.filter((table) => table !== 'pgboss.job' && !inSchema.has(table))).toEqual([]);
    // Every reason is written out.
    for (const list of lists) {
      for (const [table, reason] of Object.entries(list)) {
        expect({ table, written: reason.length >= 10 }).toEqual({ table, written: true });
      }
    }
  });
});

describe('the erasure manifest rows', () => {
  test('one tombstone row for users, every action known, no table twice for one column', () => {
    expect(ERASURE_MANIFEST.filter((row) => row.table === 'users')).toEqual([
      expect.objectContaining({ columns: [], action: 'anonymise', counsel: true }),
    ]);
    const refs = ERASURE_MANIFEST.flatMap((row) =>
      [...row.columns, ...(row.unkeyed ?? [])].map((c) => `${row.table}.${c}`),
    );
    expect(new Set(refs).size).toBe(refs.length);
    for (const row of ERASURE_MANIFEST) {
      expect(['delete', 'anonymise', 'keep', 'detach', 'transfer']).toContain(row.action);
      expect(row.source.length).toBeGreaterThan(0);
    }
  });

  test('nothing is signed yet and the tombstone is unruled, so erasure cannot run in production', () => {
    expect(TOMBSTONE_RULED).toBe(false);
    const open = unsignedCounselRows();
    expect(open.length).toBe(ERASURE_MANIFEST.filter((row) => row.counsel).length);
    expect(open.length).toBeGreaterThan(0);
    expect(unsignedCounselRows([{ ...open[0]!, counselSigned: true }])).toEqual([]);
  });
});
