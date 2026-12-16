import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0158_group_messages.sql (MOD-12-API-06, P-0561; TRX-345): the group message
// definers run as their owner with the search path pinned, only app_api may call them, their
// helpers and the integrity trigger's function are callable by no app role, the trigger is on
// group_messages, and the 0007 guard holds. What they do is proven in apps/api
// `groups-messages.integration.test.ts`.

const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const DEFINERS = [
  'send_group_message(uuid, uuid, uuid, text, uuid, text[])',
  'list_group_messages(uuid, uuid, timestamptz, uuid, int)',
  'delete_group_message(uuid, uuid, uuid)',
  'mark_group_read(uuid, uuid, uuid)',
  'set_group_reaction(uuid, uuid, uuid, text)',
  'remove_group_reaction(uuid, uuid, uuid)',
  'group_message_audience(uuid, uuid, uuid)',
];
const HELPERS = [
  'group_message_room(uuid, uuid)',
  'group_message_reaction_summary(uuid, uuid, uuid)',
  'group_messages_integrity()',
];
const ROLES = ['app_api', 'app_admin_api', 'app_worker', 'app_readonly', 'public'];

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0158 · the group message definers', () => {
  test('definers with a pinned search path for app_api only; the helpers for no app role; the trigger', async () => {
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
    const [trigger] = await owner<{ fn: string; enabled: string }[]>`
      SELECT p.proname AS fn, t.tgenabled AS enabled FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE t.tgrelid = 'group_messages'::regclass AND t.tgname = 'trg_group_messages_integrity'`;
    const definer = { definer: true, config: ['search_path=public, pg_temp'], roles: ['app_api'] };
    const helper = { definer: false, config: ['search_path=public, pg_temp'], roles: [] };
    expect({ seen, trigger }).toEqual({
      seen: {
        ...Object.fromEntries(DEFINERS.map((d) => [d, definer])),
        ...Object.fromEntries(HELPERS.map((h) => [h, helper])),
      },
      trigger: { fn: 'group_messages_integrity', enabled: 'O' },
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
            tx`SELECT * FROM send_group_message(${someone}::uuid, ${someone}::uuid, ${someone}::uuid, 'hi', NULL, '{}')`,
          () =>
            tx`SELECT * FROM list_group_messages(${someone}::uuid, ${someone}::uuid, NULL, NULL, 21)`,
          () =>
            tx`SELECT * FROM delete_group_message(${someone}::uuid, ${someone}::uuid, ${someone}::uuid)`,
          () =>
            tx`SELECT * FROM mark_group_read(${someone}::uuid, ${someone}::uuid, ${someone}::uuid)`,
          () =>
            tx`SELECT set_group_reaction(${someone}::uuid, ${someone}::uuid, ${someone}::uuid, 'x')`,
          () =>
            tx`SELECT remove_group_reaction(${someone}::uuid, ${someone}::uuid, ${someone}::uuid)`,
          () =>
            tx`SELECT * FROM group_message_audience(${someone}::uuid, ${someone}::uuid, ${someone}::uuid)`,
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
    expect(codes).toEqual(['42501', '42501', '42501', '42501', '42501', '42501', '42501']);
  });
});
