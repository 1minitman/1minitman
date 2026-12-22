import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import { postgresMemberPrivacyRequests } from './index';

// P-0802 on PostgreSQL (TRX-577, GAP-MOD16-63): the member store over migration 0233's definer, on
// the member login. Its refusals reach the API as the routes declare them. Every member and
// request is made here and removed afterwards; no seeded row or setting is changed.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;
const ready = Boolean(adminUrl && memberUrl);

describe.skipIf(!ready)('member privacy requests on PostgreSQL (P-0802)', () => {
  let admin: Database;
  let member: Database;
  const users: string[] = [];
  const run = crypto.randomUUID().slice(0, 8);

  beforeAll(() => {
    admin = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 2 });
    member = createDatabase({ url: memberUrl ?? '', surface: 'member', appEnv: 'local', max: 2 });
  });

  afterAll(async () => {
    if (users.length > 0) {
      const ids = `{${users.join(',')}}`;
      await withAdminTx(admin, async (tx) => {
        await tx.execute(sql`DELETE FROM admin_notifications
                              WHERE dedupe_key IN (SELECT 'privacy.request_created:' || id::text
                                                     FROM privacy_requests
                                                    WHERE user_id = ANY(${ids}::uuid[]))`);
        await tx.execute(sql`DELETE FROM privacy_requests WHERE user_id = ANY(${ids}::uuid[])`);
        await tx.execute(sql`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`);
      });
    }
    await Promise.all([admin.close(), member.close()]);
  });

  const addMember = async (status = 'active') => {
    const [row] = (await admin.db.execute(sql`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`mpr.${run}.${users.length}@example.test`}, 'Ada', ${status}::account_status_t, 10)
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    users.push(row!.id);
    return row!.id;
  };

  const codeOf = async (work: Promise<unknown>) => {
    try {
      await work;
      return 'ok';
    } catch (error) {
      return error instanceof ProblemError ? error.code : String(error);
    }
  };

  test('a banned member opens a request; a second of that kind is privacy_request_open; the list is theirs only, newest first', async () => {
    const store = postgresMemberPrivacyRequests(member);
    const id = await addMember('banned');
    const other = await addMember();
    await store.open(other, { kind: 'access', field: null });
    const first = await store.open(id, { kind: 'erase_account', field: null });
    expect(first).toMatchObject({
      kind: 'erase_account',
      field: null,
      status: 'open',
      completed_at: null,
    });
    expect(first.public_ref).toStartWith('PR-');
    expect(Date.parse(first.due_at)).toBeGreaterThan(Date.parse(first.created_at));
    expect(await codeOf(store.open(id, { kind: 'erase_account', field: null }))).toBe(
      'privacy_request_open',
    );
    const second = await store.open(id, { kind: 'rectify', field: 'other' });
    const list = await store.list(id);
    expect(list.map((r) => r.public_ref)).toEqual([second.public_ref, first.public_ref]);
    expect(list.map((r) => r.field)).toEqual(['other', null]);
  });

  test('a member whose deletion is now scheduled is answered deletion_state, as the guard would', async () => {
    const store = postgresMemberPrivacyRequests(member);
    const id = await addMember();
    await admin.db.execute(sql`
      UPDATE users SET status = 'deletion_pending', deletion_scheduled_for = now() + interval '14 days'
       WHERE id = ${id}::uuid`);
    expect(await codeOf(store.open(id, { kind: 'access', field: null }))).toBe('deletion_state');
  });

  test('a missing privacy.sla_days key is 503 dependency_unavailable and opens nothing (reviewer, #794)', async () => {
    const store = postgresMemberPrivacyRequests(member);
    const id = await addMember();
    const code = await withRemoteConfigForTest({ 'privacy.sla_days.object': null }, () =>
      codeOf(store.open(id, { kind: 'object', field: null })),
    );
    expect(code).toBe('dependency_unavailable');
    expect(await store.list(id)).toEqual([]);
  });
});
