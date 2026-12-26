import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0310_upload_hardening_and_age_check_id_retention.sql (P-1053, TRX-829): the two
// upload URL lives drop from 600 to 300 seconds only where they still hold the seeded 600, the
// age-check ID's retention key is seeded, 0097's column comment is corrected, and a second run
// changes nothing. The file itself is run in transactions that are rolled back.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0310_upload_hardening_and_age_check_id_retention.sql'),
  'utf8',
);

const TTL_KEYS = ['media.upload.url_ttl_seconds', 'web_uploads.url_ttl_seconds'] as const;
const KEYS = [...TTL_KEYS, 'retention.age_check_id_days'];

/** Thrown to roll a probe back: nothing it did is kept. */
class Rollback extends Error {}

/** Runs `fn` in a transaction that is always rolled back; answers what `fn` answered. */
const scratch = async <T>(fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
  let result: T | undefined;
  await owner
    .begin(async (tx) => {
      result = await fn(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return result as T;
};

const values = async (tx: postgres.Sql | postgres.TransactionSql) =>
  Object.fromEntries(
    (
      await tx<{ key: string; value: unknown }[]>`
        SELECT key, value FROM remote_config WHERE key IN ${tx([...TTL_KEYS])} ORDER BY key`
    ).map((row) => [row.key, row.value]),
  );

const mediaIdComment = async (tx: postgres.Sql | postgres.TransactionSql) => {
  const [row] = await tx<{ comment: string | null }[]>`
    SELECT col_description('age_verification_requests'::regclass, a.attnum) AS comment
      FROM pg_attribute a
     WHERE a.attrelid = 'age_verification_requests'::regclass AND a.attname = 'media_id'`;
  return row?.comment ?? null;
};

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0310 · upload hardening and the age-check ID retention (P-1053)', () => {
  test('the upload URL lives are 300 where they were the seeded 600; an edited value is kept', async () => {
    expect(await values(owner)).toEqual({
      'media.upload.url_ttl_seconds': 300,
      'web_uploads.url_ttl_seconds': 300,
    });
    // As before 0310: one key still at the seed, the other edited by an admin.
    const after = await scratch(async (tx) => {
      await tx`UPDATE remote_config SET value = '600'::jsonb WHERE key = 'media.upload.url_ttl_seconds'`;
      await tx`UPDATE remote_config SET value = '450'::jsonb WHERE key = 'web_uploads.url_ttl_seconds'`;
      await tx.unsafe(MIGRATION);
      return values(tx);
    });
    expect(after).toEqual({
      'media.upload.url_ttl_seconds': 300,
      'web_uploads.url_ttl_seconds': 450,
    });
    // The other way round.
    const swapped = await scratch(async (tx) => {
      await tx`UPDATE remote_config SET value = '900'::jsonb WHERE key = 'media.upload.url_ttl_seconds'`;
      await tx`UPDATE remote_config SET value = '600'::jsonb WHERE key = 'web_uploads.url_ttl_seconds'`;
      await tx.unsafe(MIGRATION);
      return values(tx);
    });
    expect(swapped).toEqual({
      'media.upload.url_ttl_seconds': 900,
      'web_uploads.url_ttl_seconds': 300,
    });
  });

  test('retention.age_check_id_days is seeded: 365 days, int, server-only, 1..365, group privacy, set by counsel', async () => {
    const [row] = await owner<Record<string, unknown>[]>`
      SELECT value, value_type, is_public, min_value::int AS min, max_value::int AS max, unit,
             group_key, source_ref, description
        FROM remote_config WHERE key = 'retention.age_check_id_days'`;
    expect(row).toMatchObject({
      value: 365,
      value_type: 'int',
      is_public: false,
      min: 1,
      max: 365,
      unit: 'days',
      group_key: 'privacy',
      source_ref: 'TRX-829; DB-06',
    });
    expect(String(row!.description)).toContain('set by counsel');
    expect(String(row!.description)).toContain("the owner's and legal's decision");
  });

  test('the comment on age_verification_requests.media_id says the ID is kept 12 months after the decision, then purged', async () => {
    const comment = await mediaIdComment(owner);
    expect(comment).toContain('Kept 12 months after the decision');
    expect(comment).toContain('1MM-DB-06');
    expect(comment).toContain('retention.purge deletes its files');
    expect(comment).not.toContain('deleted on decision');
  });

  test('a second run changes nothing: no key row is rewritten and the comment stays', async () => {
    const before = await owner<Record<string, unknown>[]>`
      SELECT * FROM remote_config WHERE key IN ${owner(KEYS)} ORDER BY key`;
    const comment = await mediaIdComment(owner);
    const again = await scratch(async (tx) => {
      await tx.unsafe(MIGRATION);
      return {
        rows: await tx<Record<string, unknown>[]>`
          SELECT * FROM remote_config WHERE key IN ${tx(KEYS)} ORDER BY key`,
        // A row this transaction wrote carries its id: none may.
        rewritten: await tx<{ key: string }[]>`
          SELECT key FROM remote_config
           WHERE key IN ${tx(KEYS)} AND xmin::text = (pg_current_xact_id()::text::bigint % 4294967296)::text`,
        comment: await mediaIdComment(tx),
      };
    });
    expect(before).toHaveLength(3);
    expect({
      rows: [...again.rows],
      rewritten: [...again.rewritten],
      comment: again.comment,
    }).toEqual({ rows: [...before], rewritten: [], comment });
  });
});
