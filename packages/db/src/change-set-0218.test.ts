import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import { databaseReady, withSharedTablesLock } from './test-env';
import { withMemberTx } from './transactions';

// Proves migration 0218_block_surface_blocked_list.sql (MOD-09-API-followup, P-0755, TRX-532) on a
// real database: the `blocks.surface` CHECK and block_member() (a SECURITY DEFINER, 0099's body)
// each take `blocked_list` and the six earlier surfaces, and still refuse anything else; the
// function keeps its search_path, its definer rights and its grants (app_api only, never PUBLIC).
// The live CHECK is held equal to the contracts' BLOCK_SURFACES by the API's blocks test. Calls run
// as the member API (app_api with the member context); fixtures use the worker login.

const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);

const SURFACES = [
  'chat_actions',
  'spec_profile',
  'dm_thread',
  'call_ended',
  'group',
  'report',
  'blocked_list',
];

/** The SQLSTATE of a failed query, through Drizzle's wrapping. */
const codeOf = (error: unknown): string => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const found = (e as { code?: unknown }).code;
    if (typeof found === 'string') return found;
  }
  return 'none';
};

describe.skipIf(!ready)('0218 · blocked_list is a block surface', () => {
  let member: Database;
  let worker: Database;
  const made: string[] = [];

  beforeAll(() => {
    member = createDatabase({ url: urls.api!, surface: 'member', appEnv: 'local', max: 2 });
    worker = createDatabase({ url: urls.worker!, surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    if (made.length > 0) {
      await withSharedTablesLock(async () => {
        await worker.db.execute(sql`DELETE FROM users WHERE id IN ${made}`);
      }, urls.worker);
    }
    await member.close();
    await worker.close();
  });

  const newMember = async () => {
    const [row] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, country)
      VALUES (${`p0755-${randomUUID()}@example.test`}, 'Synthetic', 'active', 10, 'NG')
      RETURNING id::text AS id`);
    made.push(row!.id);
    return row!.id;
  };

  const block = (actor: string, target: string, surface: string) =>
    withMemberTx(member, actor, (tx) =>
      tx.execute<{ id: string }>(sql`
        SELECT o_block_id::text AS id FROM block_member(${actor}::uuid, ${target}::uuid, ${surface}, 6)`),
    );

  test('every surface, blocked_list among them, is taken by block_member() and stored', async () => {
    const actor = await newMember();
    for (const surface of SURFACES) {
      const target = await newMember();
      const [row] = await block(actor, target, surface);
      const [stored] = await worker.db.execute<{ surface: string }>(sql`
        SELECT surface FROM blocks WHERE id = ${row!.id}::uuid`);
      expect([surface, stored?.surface]).toEqual([surface, surface]);
    }
  });

  test('anything else is still refused: by block_member() (22023) and by the CHECK (23514)', async () => {
    const actor = await newMember();
    const target = await newMember();
    let refused = 'none';
    try {
      await block(actor, target, 'profile_menu');
    } catch (error) {
      refused = codeOf(error);
    }
    expect(refused).toBe('22023');
    let checked = 'none';
    try {
      await worker.db.execute(sql`
        INSERT INTO blocks (blocker_id, blocked_id, surface)
        VALUES (${actor}::uuid, ${target}::uuid, 'profile_menu')`);
    } catch (error) {
      checked = codeOf(error);
    }
    expect(checked).toBe('23514');
  });

  test('the CHECK names exactly the seven surfaces', async () => {
    const [row] = await worker.db.execute<{ def: string }>(sql`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'public.blocks'::regclass AND conname = 'blocks_surface_check'`);
    const named = [...(row?.def ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(named.sort()).toEqual([...SURFACES].sort());
  });

  test('block_member() keeps its definer rights, search_path and grants', async () => {
    const [fn] = await worker.db.execute<{
      definer: boolean;
      config: string[] | null;
      public_exec: boolean;
      api_exec: boolean;
    }>(sql`
      SELECT p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api_exec
        FROM pg_proc p
       WHERE p.oid = 'public.block_member(uuid, uuid, text, int)'::regprocedure`);
    expect(fn).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      public_exec: false,
      api_exec: true,
    });
  });
});
