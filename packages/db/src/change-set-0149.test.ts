import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0149_group_invites.sql (MOD-12-API-05, P-0550; TRX-335): the invite definers
// and the member reads run as their owner with the search path pinned, only app_api may call them,
// their helpers are callable by nobody else, and the 0007 guard holds. What they do is proven in
// apps/api `groups-invites.integration.test.ts`.

const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const DEFINERS = [
  'send_group_invites(uuid, uuid, uuid[])',
  'accept_group_invite(uuid, uuid)',
  'decline_group_invite(uuid, uuid)',
  'list_my_group_invites(uuid, timestamptz, uuid, int)',
  'list_invite_candidates(uuid, text, text, uuid, int)',
  'list_group_members(uuid, uuid, group_member_status_t, int, timestamptz, uuid, int)',
];
const HELPERS = [
  'group_invite_connected(uuid, uuid)',
  'group_invite_reachable(uuid)',
  'group_config_int(text, int)',
];
const ROLES = ['app_api', 'app_admin_api', 'app_worker', 'app_readonly', 'public'];

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0149 · the group invite definers', () => {
  test('definers with a pinned search path for app_api only; the helpers for no app role', async () => {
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
    const definer = { definer: true, config: ['search_path=public, pg_temp'], roles: ['app_api'] };
    const helper = { definer: false, config: ['search_path=public, pg_temp'], roles: [] };
    expect(seen).toEqual({
      ...Object.fromEntries(DEFINERS.map((d) => [d, definer])),
      ...Object.fromEntries(HELPERS.map((h) => [h, helper])),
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
          () =>
            tx`SELECT * FROM send_group_invites(${someone}::uuid, ${someone}::uuid, '{}'::uuid[])`,
          () => tx`SELECT accept_group_invite(${someone}::uuid, ${someone}::uuid)`,
          () => tx`SELECT decline_group_invite(${someone}::uuid, ${someone}::uuid)`,
          () => tx`SELECT * FROM list_my_group_invites(${someone}::uuid, NULL, NULL, 21)`,
          () => tx`SELECT * FROM list_invite_candidates(${someone}::uuid, NULL, NULL, NULL, 21)`,
          () =>
            tx`SELECT * FROM list_group_members(${someone}::uuid, ${someone}::uuid, 'active', NULL, NULL, NULL, 21)`,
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
    expect(codes).toEqual(['42501', '42501', '42501', '42501', '42501', '42501']);
  });
});
