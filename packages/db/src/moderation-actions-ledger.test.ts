import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// MOD-09 rule 21 (P-0649, TRX-430): `moderation_actions` is append-only. No login can change or
// remove a row, the owner included (trigger trg_mod_actions_immutable, forbid_mutation()); an
// overturn is a new row with reverses_action_id (proved in safety-appeals.integration.test.ts).
// The fixture row is removed again the way the erasure job does it, with session_replication_role.
const urls = {
  owner: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const logins = {
  owner: connect(urls.owner),
  api: connect(urls.api),
  admin: connect(urls.admin),
  worker: connect(urls.worker),
};

let member: string;
let action: string;

beforeAll(async () => {
  if (!ready) return;
  const [user] = await logins.owner<{ id: string }[]>`
    INSERT INTO users (email, first_name) VALUES (${`p0649-${randomUUID()}@example.test`}, 'Synthetic')
    RETURNING id::text AS id`;
  member = user!.id;
  const [row] = await logins.owner<{ id: string }[]>`
    INSERT INTO moderation_actions (actor_kind, target_user_id, target_type, action, reason_code)
    VALUES ('system', ${member}, 'user', 'warn', 'harass') RETURNING id::text AS id`;
  action = row!.id;
});

afterAll(async () => {
  if (ready && action) {
    await logins.owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM moderation_actions WHERE id = ${action}`;
      await tx`DELETE FROM users WHERE id = ${member}`;
    });
  }
  await Promise.all(Object.values(logins).map((sql) => sql.end()));
});

/** The SQLSTATE a statement is refused with, or how many rows it changed. */
const attempt = async (run: () => PromiseLike<{ count: number }>): Promise<string> => {
  try {
    return `changed ${(await run()).count}`;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

describe.skipIf(!ready)('MOD-09 rule 21: moderation_actions is append-only (P-0649)', () => {
  test('rule 21: no login updates or deletes a moderation action, the owner included; the row stays as written', async () => {
    const outcome: Record<string, [string, string]> = {};
    for (const [name, sql] of Object.entries(logins)) {
      outcome[name] = [
        await attempt(
          () => sql`UPDATE moderation_actions SET reason_code = 'spam' WHERE id = ${action}`,
        ),
        await attempt(() => sql`DELETE FROM moderation_actions WHERE id = ${action}`),
      ];
    }
    // The owner sees the row, so only the trigger can stop it. Another login is refused, or (under
    // row-level security, which may hide the row) changes nothing; it never changes the row.
    expect(outcome.owner).toEqual(['42501', '42501']);
    for (const name of ['api', 'admin', 'worker'] as const) {
      for (const result of outcome[name]!) expect(['42501', 'changed 0']).toContain(result);
    }
    const [row] = await logins.owner<{ action: string; reason_code: string }[]>`
      SELECT action::text AS action, reason_code FROM moderation_actions WHERE id = ${action}`;
    expect(row).toEqual({ action: 'warn', reason_code: 'harass' });
  });
});
