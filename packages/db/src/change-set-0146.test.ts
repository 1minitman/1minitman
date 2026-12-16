import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0146_group_membership.sql (MOD-12-API-04, P-0547; TRX-332): the four membership
// definers run as their owner with the search path pinned, only app_api may call them, their
// helpers are callable by nobody else, and the 0007 guard holds. What they write is proven in
// apps/api `groups-membership.integration.test.ts`.

const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const DEFINERS = [
  'join_group(uuid, uuid)',
  'leave_group(uuid, uuid)',
  'decide_join_request(uuid, uuid, uuid, boolean)',
  'remove_member(uuid, uuid, uuid)',
];
const HELPERS = ['group_member_cap(smallint)', 'group_manager_role(uuid, uuid)'];
const ROLES = ['app_api', 'app_admin_api', 'app_worker', 'app_readonly', 'public'];

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0146 · the group membership definers', () => {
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
      'join_group(uuid, uuid)': definer,
      'leave_group(uuid, uuid)': definer,
      'decide_join_request(uuid, uuid, uuid, boolean)': definer,
      'remove_member(uuid, uuid, uuid)': definer,
      'group_member_cap(smallint)': helper,
      'group_manager_role(uuid, uuid)': helper,
    });
  });

  test('the 0007 guard: with a member context, only that member (or manager) may act', async () => {
    const codes: string[] = [];
    await owner
      .begin(async (tx) => {
        const someone = crypto.randomUUID();
        await tx`SELECT set_config('app.user_id', ${crypto.randomUUID()}, true)`;
        await tx.unsafe('SET LOCAL ROLE app_api');
        for (const call of [
          () => tx`SELECT join_group(${someone}::uuid, ${someone}::uuid)`,
          () => tx`SELECT leave_group(${someone}::uuid, ${someone}::uuid)`,
          () =>
            tx`SELECT decide_join_request(${someone}::uuid, ${someone}::uuid, ${someone}::uuid, true)`,
          () => tx`SELECT remove_member(${someone}::uuid, ${someone}::uuid, ${someone}::uuid)`,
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
    expect(codes).toEqual(['42501', '42501', '42501', '42501']);
  });
});
