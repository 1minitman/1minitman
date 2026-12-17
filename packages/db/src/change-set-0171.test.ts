import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0171_group_system_messages.sql (MOD-12-API-07, P-0576; TRX-361): the system card
// definer and the two 0158 definers it replaces run as their owner with the search path pinned,
// only app_api may call them, the 0007 guard holds, and the meet-up index is on group_messages.
// What they do is proven in apps/api `groups-system-messages.integration.test.ts`.

const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const DEFINERS = [
  'post_group_system_message(uuid, uuid, uuid, boolean)',
  'delete_group_message(uuid, uuid, uuid)',
  'mark_group_read(uuid, uuid, uuid)',
];
const ROLES = ['app_api', 'app_admin_api', 'app_worker', 'app_readonly', 'public'];

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0171 · the group system card', () => {
  test('definers with a pinned search path for app_api only; the meet-up index', async () => {
    const seen: Record<string, unknown> = {};
    for (const signature of DEFINERS) {
      const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
        SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = ${signature}::regprocedure`;
      const rows = await owner<{ role: string; ok: boolean }[]>`
        SELECT r AS role, has_function_privilege(r, ${signature}, 'EXECUTE') AS ok FROM unnest(${ROLES}::text[]) AS r`;
      seen[signature] = {
        definer: fn!.definer,
        config: fn!.config,
        roles: rows.filter((r) => r.ok).map((r) => r.role),
      };
    }
    const [index] = await owner<{ def: string }[]>`
      SELECT pg_get_indexdef(indexrelid) AS def FROM pg_index
       WHERE indexrelid = 'idx_group_msgs_meetup'::regclass`;
    const definer = { definer: true, config: ['search_path=public, pg_temp'], roles: ['app_api'] };
    expect({ seen, index: index!.def.replace(/^.* USING /, '') }).toEqual({
      seen: Object.fromEntries(DEFINERS.map((d) => [d, definer])),
      index: 'btree (group_id, meetup_id) WHERE (meetup_id IS NOT NULL)',
    });
  });

  test('the 0007 guard: with a member context, only that member may post a card', async () => {
    let code = 'ok';
    await owner
      .begin(async (tx) => {
        const someone = crypto.randomUUID();
        await tx`SELECT set_config('app.user_id', ${crypto.randomUUID()}, true)`;
        await tx.unsafe('SET LOCAL ROLE app_api');
        try {
          await tx`SELECT * FROM post_group_system_message(${someone}::uuid, ${someone}::uuid, ${someone}::uuid, true)`;
        } catch (error) {
          code = (error as { code?: string }).code ?? 'error';
        }
        throw new Error('rollback');
      })
      .catch(() => undefined);
    expect(code).toBe('42501');
  });
});
