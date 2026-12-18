import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl } from '../platform/test-database';
import { ERASURE_MANIFEST, unsignedCounselRows } from './manifest';

// The erasure manifest is complete (MOD-16-WRK-02, P-0692; DB-06 §6.4's recommendation; MOD-16
// §11): every foreign key to `users` in the migrated schema has a manifest row, and every row names
// a key that exists. The list comes from the catalogue, never from memory: a new table that refers
// to a member fails here until its row is added (and reviewed with the owner and counsel).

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
});

describe('the erasure manifest rows', () => {
  test('one tombstone row for users, every action known, no table twice for one column', () => {
    expect(ERASURE_MANIFEST.filter((row) => row.table === 'users')).toEqual([
      expect.objectContaining({ columns: [], action: 'anonymise', counsel: true }),
    ]);
    const refs = ERASURE_MANIFEST.flatMap((row) => row.columns.map((c) => `${row.table}.${c}`));
    expect(new Set(refs).size).toBe(refs.length);
    for (const row of ERASURE_MANIFEST) {
      expect(['delete', 'anonymise', 'keep', 'detach', 'transfer']).toContain(row.action);
      expect(row.source.length).toBeGreaterThan(0);
    }
  });

  test('nothing is signed yet: every counsel row is still open, so erasure cannot run in production', () => {
    const open = unsignedCounselRows();
    expect(open.length).toBe(ERASURE_MANIFEST.filter((row) => row.counsel).length);
    expect(open.length).toBeGreaterThan(0);
    expect(unsignedCounselRows([{ ...open[0]!, counselSigned: true }])).toEqual([]);
  });
});
