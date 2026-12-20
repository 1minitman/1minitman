import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl } from '../platform/test-database';
import {
  ERASURE_MANIFEST,
  NOT_MEMBER_COLUMNS,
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
