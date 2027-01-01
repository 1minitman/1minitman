import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady, setMemberRoleForTest } from './test-env';

// The member-role helper tests use (P-0509): role, plan and verified flag set as the owner and
// read by the app logins; an optional grant and role-history row; a missing member refused, with
// nothing written. Members are this file's own and deleted at the end.
const urls = {
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const worker = postgres(urls.worker ?? '', { max: 1, onnotice: () => {} });
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
const made: string[] = [];

const member = async () => {
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO users (email, country) VALUES (${`role-fixture.${run}.${made.length}@example.test`}, 'NG')
    RETURNING id::text AS id`;
  made.push(row!.id);
  return row!.id;
};

const state = async (id: string) =>
  (
    await worker<{ role: string; plan: string; is_verified: boolean; verified: boolean }[]>`
      SELECT role::text AS role, plan::text AS plan, is_verified, verified_at IS NOT NULL AS verified
        FROM users WHERE id = ${id}`
  )[0];

afterAll(async () => {
  if (made.length > 0) {
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM role_history WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM entitlement_grants WHERE user_id = ANY(${made}::uuid[])`;
      await tx`DELETE FROM users WHERE id = ANY(${made}::uuid[])`;
    });
  }
  await worker.end();
  await owner.end();
});

describe.skipIf(!ready)('setMemberRoleForTest', () => {
  test('a paid role is set verified, and every login reads it', async () => {
    const id = await member();
    expect(await setMemberRoleForTest(id, { role: 'SUPER', plan: 'gold' })).toEqual({
      grantId: null,
    });
    expect(await state(id)).toEqual({
      role: 'SUPER',
      plan: 'gold',
      is_verified: true,
      verified: true,
    });
  });

  test('BASIC is unverified by default and clears verified_at', async () => {
    const id = await member();
    await setMemberRoleForTest(id, { role: 'ACTIVE' });
    await setMemberRoleForTest(id, { role: 'BASIC' });
    expect(await state(id)).toEqual({
      role: 'BASIC',
      plan: 'free',
      is_verified: false,
      verified: false,
    });
  });

  test('a grant and a role-history row are written with the role', async () => {
    const id = await member();
    const at = new Date('2026-12-01T00:00:00Z');
    const { grantId } = await setMemberRoleForTest(id, {
      role: 'CLASSIC',
      plan: 'premium',
      // A live grant: its end relative to the clock, never a fixed date that passes (P-1389).
      grant: {
        source: 'admin_comp',
        plan: 'premium',
        endsAt: new Date(Date.now() + 30 * 86_400_000),
      },
      history: { reason: 'admin_comp', actorKind: 'admin', createdAt: at },
    });
    const [grant] = await worker<{ id: string; source: string; plan: string; live: boolean }[]>`
      SELECT id::text AS id, source::text AS source, plan_code::text AS plan, revoked_at IS NULL AS live
        FROM entitlement_grants WHERE user_id = ${id}`;
    expect(grant).toEqual({ id: grantId!, source: 'admin_comp', plan: 'premium', live: true });
    const history = await worker<Record<string, unknown>[]>`
      SELECT from_role::text AS from_role, to_role::text AS to_role, from_plan::text AS from_plan,
             to_plan::text AS to_plan, reason, actor_kind::text AS actor_kind, created_at
        FROM role_history WHERE user_id = ${id}`;
    expect([...history]).toEqual([
      {
        from_role: 'BASIC',
        to_role: 'CLASSIC',
        from_plan: 'free',
        to_plan: 'premium',
        reason: 'admin_comp',
        actor_kind: 'admin',
        created_at: at,
      },
    ]);
  });

  test('a badge grant needs no plan and grants verified', async () => {
    const id = await member();
    const { grantId } = await setMemberRoleForTest(id, {
      role: 'ACTIVE',
      grant: { source: 'badge' },
      history: { reason: 'badge_approved' },
    });
    const [grant] = await worker<{ id: string; verified: boolean; plan: string | null }[]>`
      SELECT id::text AS id, grants_verified AS verified, plan_code::text AS plan
        FROM entitlement_grants WHERE user_id = ${id}`;
    expect(grant).toEqual({ id: grantId!, verified: true, plan: null });
    const [row] = await worker<{ actor_kind: string }[]>`
      SELECT actor_kind::text AS actor_kind FROM role_history WHERE user_id = ${id}`;
    expect(row).toEqual({ actor_kind: 'system' });
  });

  test('a missing member is refused and nothing is written', async () => {
    const missing = '0193a000-0000-7000-8000-00000000f509';
    await expect(
      setMemberRoleForTest(missing, {
        role: 'ACTIVE',
        grant: { source: 'badge' },
        history: { reason: 'x' },
      }),
    ).rejects.toThrow(`no member ${missing}`);
    const [count] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM entitlement_grants WHERE user_id = ${missing}`;
    expect(count!.n).toBe(0);
  });

  test('a write the table refuses rolls the whole call back', async () => {
    const id = await member();
    await expect(
      setMemberRoleForTest(id, {
        role: 'SUPER',
        plan: 'gold',
        // The grant's period ends before it starts: the table's CHECK refuses it.
        grant: {
          source: 'subscription',
          plan: 'gold',
          startsAt: new Date('2027-01-02T00:00:00Z'),
          endsAt: new Date('2027-01-01T00:00:00Z'),
        },
      }),
    ).rejects.toThrow();
    expect(await state(id)).toEqual({
      role: 'BASIC',
      plan: 'free',
      is_verified: false,
      verified: false,
    });
  });
});
