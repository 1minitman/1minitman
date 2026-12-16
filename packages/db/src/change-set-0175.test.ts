import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0175_group_manage.sql (MOD-12-API-08, P-0580; TRX-365): the owner and admin
// definers run as their owner with the search path pinned, only app_api may call them, the helper
// is callable by no app role, the 0007 guard holds, and groups.pinned_max is seeded. What they do
// is proven in apps/api `groups-manage.integration.test.ts`.

const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const DEFINERS = [
  'update_group(uuid, uuid, text, jsonb)',
  'delete_group(uuid, uuid)',
  'set_group_member_role(uuid, uuid, uuid, group_role_t)',
  'transfer_group(uuid, uuid, uuid)',
  'set_group_message_pinned(uuid, uuid, uuid, boolean)',
  'list_group_pinned(uuid, uuid)',
  'group_update_audience(uuid, uuid)',
];
const HELPERS = ['group_manage_room(uuid, uuid)'];
const ROLES = ['app_api', 'app_admin_api', 'app_worker', 'app_readonly', 'public'];

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0175 · the group owner and admin controls', () => {
  test('definers with a pinned search path for app_api only; the helper for no app role; the key', async () => {
    const seen: Record<string, unknown> = {};
    for (const signature of [...DEFINERS, ...HELPERS]) {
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
    const [key] = await owner<
      { value: unknown; public: boolean; min: string; max: string; group: string }[]
    >`
      SELECT value, is_public AS public, min_value::text AS min, max_value::text AS max,
             group_key AS group
        FROM remote_config WHERE key = 'groups.pinned_max'`;
    const definer = { definer: true, config: ['search_path=public, pg_temp'], roles: ['app_api'] };
    const helper = { definer: false, config: ['search_path=public, pg_temp'], roles: [] };
    expect({ seen, key }).toEqual({
      seen: {
        ...Object.fromEntries(DEFINERS.map((d) => [d, definer])),
        ...Object.fromEntries(HELPERS.map((h) => [h, helper])),
      },
      key: { value: 3, public: true, min: '1', max: '20', group: 'groups' },
    });
  });

  test('the 0007 guard: with a member context, only that member may act or read', async () => {
    const codes: string[] = [];
    await owner
      .begin(async (tx) => {
        const someone = crypto.randomUUID();
        await tx`SELECT set_config('app.user_id', ${crypto.randomUUID()}, true)`;
        await tx.unsafe('SET LOCAL ROLE app_api');
        for (const call of [
          () => tx`SELECT update_group(${someone}::uuid, ${someone}::uuid, '1', '{}'::jsonb)`,
          () => tx`SELECT delete_group(${someone}::uuid, ${someone}::uuid)`,
          () =>
            tx`SELECT set_group_member_role(${someone}::uuid, ${someone}::uuid, ${someone}::uuid, 'admin')`,
          () => tx`SELECT transfer_group(${someone}::uuid, ${someone}::uuid, ${someone}::uuid)`,
          () =>
            tx`SELECT set_group_message_pinned(${someone}::uuid, ${someone}::uuid, ${someone}::uuid, true)`,
          () => tx`SELECT * FROM list_group_pinned(${someone}::uuid, ${someone}::uuid)`,
          () => tx`SELECT * FROM group_update_audience(${someone}::uuid, ${someone}::uuid)`,
        ]) {
          await tx`SAVEPOINT s`;
          try {
            await call();
            codes.push('ok');
          } catch (error) {
            codes.push((error as { code?: string }).code ?? 'error');
          }
          await tx`ROLLBACK TO SAVEPOINT s`;
        }
        throw new Error('rollback');
      })
      .catch(() => undefined);
    expect(codes).toEqual(Array.from({ length: 7 }, () => '42501'));
  });
});
