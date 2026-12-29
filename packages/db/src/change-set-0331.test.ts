import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0331_site_publish_deployments.sql (MOD-15-OPS-01, P-1128, TRX-902) on a real
// database: `cms_publish_runs` gains `build_ref`, `deployment_id` and `rolled_back_to`, nullable
// text of at most 100 characters each, with their comments; a queued run needs none of them, and
// the worker writes them. Each case runs in a transaction that is rolled back.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const worker = postgres(urls.worker ?? '', { max: 1, onnotice: () => {} });

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

const rolledBack = async <T>(sql: postgres.Sql, body: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await sql.begin(async (tx) => {
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

/** One statement under a savepoint: null, or its SQLSTATE. */
const attempt = async (tx: Tx, query: string) => {
  await tx`SAVEPOINT c`;
  try {
    await tx.unsafe(query);
    await tx`RELEASE SAVEPOINT c`;
    return null;
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT c`;
    return (error as { code?: string }).code ?? 'error';
  }
};

const COLUMNS = ['build_ref', 'deployment_id', 'rolled_back_to'];

describe.skipIf(!ready)('migration 0331: the publish run deployment ids (P-1128, TRX-902)', () => {
  afterAll(() => Promise.all([owner.end(), worker.end()]));

  test('three nullable text columns, each with its comment', async () => {
    const rows = await owner<{ column_name: string; data_type: string; is_nullable: string }[]>`
      SELECT column_name, data_type, is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'cms_publish_runs'
         AND column_name = ANY(${COLUMNS}) ORDER BY column_name`;
    expect([...rows]).toEqual([
      { column_name: 'build_ref', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'deployment_id', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'rolled_back_to', data_type: 'text', is_nullable: 'YES' },
    ]);
    const comments = await owner<{ name: string; comment: string | null }[]>`
      SELECT a.attname AS name, col_description(a.attrelid, a.attnum) AS comment
        FROM pg_attribute a
       WHERE a.attrelid = 'public.cms_publish_runs'::regclass AND a.attname = ANY(${COLUMNS})
       ORDER BY a.attname`;
    expect(comments.map((c) => [c.name, c.comment?.startsWith('P-1128 (TRX-902)')])).toEqual([
      ['build_ref', true],
      ['deployment_id', true],
      ['rolled_back_to', true],
    ]);
  });

  test('a queued run needs none; the worker writes each id; more than 100 characters is refused', async () => {
    const outcome = await rolledBack(worker, async (tx) => {
      const [row] = await tx<{ id: string; build_ref: string | null }[]>`
        INSERT INTO cms_publish_runs (entity_type, entity_id, version, status, trigger)
        VALUES ('site_pages', 'p0331', 1, 'queued', 'publish')
        RETURNING id::text AS id, build_ref`;
      const id = row!.id;
      const [written] = await tx<
        { build_ref: string; deployment_id: string; rolled_back_to: string }[]
      >`
        UPDATE cms_publish_runs
           SET build_ref = ${id}, deployment_id = 'dep-0331', rolled_back_to = 'dep-0330'
         WHERE id = ${id}::uuid
        RETURNING build_ref, deployment_id, rolled_back_to`;
      const long = 'x'.repeat(101);
      const tooLong = [];
      for (const column of COLUMNS) {
        tooLong.push(
          await attempt(
            tx,
            `UPDATE cms_publish_runs SET ${column} = '${long}' WHERE id = '${id}'::uuid`,
          ),
        );
      }
      const exactly = await attempt(
        tx,
        `UPDATE cms_publish_runs SET deployment_id = '${'y'.repeat(100)}' WHERE id = '${id}'::uuid`,
      );
      return { queued: row!.build_ref, written: { ...written }, tooLong, exactly, id };
    });
    expect(outcome.queued).toBeNull();
    expect(outcome.written).toEqual({
      build_ref: outcome.id,
      deployment_id: 'dep-0331',
      rolled_back_to: 'dep-0330',
    });
    expect(outcome.tooLong).toEqual(['23514', '23514', '23514']);
    expect(outcome.exactly).toBeNull();
  });
});
