import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { MEMBER_360_TAB_SCHEMAS } from '@1minitman/contracts';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createLogger } from '../../platform/logger';
import { createAdminGuards, createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createMemberSetupModule } from '../member-identity/signup-module';
import {
  createMemberDeletion,
  createMemberExports,
  postgresMemberDeletionStore,
  postgresMemberExportStore,
  postgresMemberPrivacyRequests,
} from '../privacy';
import { createMember360Store } from './index';

// MOD-16 exit gate, ruling R6 (P-1453, TRX-1228) on PostgreSQL: the Member 360 privacy data read
// against real data, i.e. rows the member wrote through MOD-16's and MOD-03's own member routes
// (rather than the INSERTs of `member-360-03b`): a location consent granted then withdrawn through
// `POST /v1/consents`, a data export through `POST /v1/me/export`, a privacy request through
// `POST /v1/me/privacy-requests` and an account deletion through `POST /v1/me/deletion`. A
// `users.read` admin's Consents and Data requests tabs then show each, as the member made it, in
// the tabs' strict schemas: the consent's current state and its history (address and user agent
// masked), the export's state, the deletion's state with its objects still pending, and the
// request's state and dates (its detail only with `privacy.requests`, P-1042). Another member's
// rows never appear. P-1464 (TRX-1239): the legal holds covering a member (one on them, on a report
// they made or are named in, on a conversation they take part in) read in the Data requests tab
// for a holder of `privacy.legal_holds` only, and are left out for `users.read` alone. The holds,
// the report and the conversation are inserted as the owner (placing a hold is an approval's
// executor, not a member route). Everything carries this run's id and is removed afterwards.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

type Json = Record<string, unknown>;
interface Tab {
  tab: string;
  sections: Record<string, { items: Json[] }>;
}

describe.skipIf(!memberUrl || !adminUrl || !ownerUrl)(
  'Member 360 privacy data on real MOD-16 data (P-1453, ruling R6)',
  () => {
    let memberDb: Database;
    let adminDb: Database;
    let owner: postgres.Sql;
    let access: AdminAccess;
    let app: ReturnType<typeof createApp>;
    const run = crypto.randomUUID().slice(0, 8);
    const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
    const members: string[] = [];
    const admins: string[] = [];
    const roleIds: string[] = [];
    let cookie = '';
    let holdsCookie = '';
    let ada = '';
    let bola = '';
    let carl = '';
    const holdRef: Record<'adaUser' | 'report' | 'conversation' | 'bolaUser', string> = {
      adaUser: '',
      report: '',
      conversation: '',
      bolaUser: '',
    };
    const HOLD_REASON = `Synthetic hold reason ${run}`;

    // The bearer token is the member's id: enough for a test of the routes behind the guard.
    const ports: MemberAuthPorts = {
      tokens: {
        verify: (token) =>
          Promise.resolve(
            members.includes(token)
              ? { memberId: token, sessionId: crypto.randomUUID(), clientKind: 'app' }
              : null,
          ),
      },
      denyList: { isDenied: () => Promise.resolve(false) },
      recentAuth: { isRecent: () => Promise.resolve(true) },
      accountStatus: {
        statusOf: async (id) => {
          const [row] = await owner<{ status: string }[]>`
            SELECT status::text AS status FROM users WHERE id = ${id}::uuid`;
          return (row?.status ?? null) as never;
        },
      },
    };

    const makeMember = async (label: string) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO users (email, first_name, status, onboarding_step, onboarding_completed_at,
                           locale, country)
        VALUES (${`m360p.${label}.${run}@example.test`}, 'Synthetic', 'active', 10, now(), 'en',
                'NG')
        RETURNING id::text AS id`;
      members.push(row!.id);
      return row!.id;
    };

    const asMember = (memberId: string, method: string, path: string, body?: unknown) =>
      app.request(`/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${memberId}`,
          'cf-connecting-ip': '203.0.113.31',
          'user-agent': 'm360-privacy-member',
          'idempotency-key': crypto.randomUUID(),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const tab = async (
      memberId: string,
      name: 'consents' | 'data-requests',
      as = cookie,
      query = '',
    ) => {
      const res = await app.request(`/admin/v1/members/${memberId}/${name}${query}`, {
        headers: { cookie: as, 'cf-connecting-ip': '203.0.113.32', 'user-agent': 'm360-privacy' },
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      const body = JSON.parse(text) as Tab;
      // The strict schema: no field the contract does not name.
      MEMBER_360_TAB_SCHEMAS[name].parse(body);
      return { text, body };
    };

    beforeAll(async () => {
      memberDb = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 4 });
      adminDb = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 4 });
      owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
      access = createAdminAccess({ appEnv: 'local', database: adminDb });

      // A member-record admin: users.read only, everywhere (the tabs' own permission).
      const adminId = await withAdminTx(adminDb, async (tx) => {
        const [role] = await tx
          .insert(adminRoles)
          .values({
            key: `t_mprivacy_${letters}`,
            name: 'Test member reader',
            description: 'Member 360 privacy data test role',
          })
          .returning({ id: adminRoles.id });
        roleIds.push(role!.id);
        await tx
          .insert(adminRolePermissions)
          .values({ roleId: role!.id, permissionKey: 'users.read' });
        const [user] = await tx
          .insert(adminUsers)
          .values({
            email: `m360p.reader.${run}@1minit.com`,
            fullName: 'Synthetic Reader',
            displayName: 'Reader',
            status: 'active',
            passwordHash: 'synthetic-not-a-real-hash',
            passwordSetAt: new Date(),
          })
          .returning({ id: adminUsers.id });
        await tx
          .insert(adminUserRoles)
          .values({ adminId: user!.id, roleId: role!.id, scopeKind: 'global' });
        await tx.insert(adminMfaFactors).values({
          adminId: user!.id,
          kind: 'totp',
          label: 'test',
          totpSecretEnc: new Uint8Array([1]),
          confirmedAt: new Date(),
        });
        return user!.id;
      });
      admins.push(adminId);
      const [factor] = await adminDb.db
        .select({ id: adminMfaFactors.id })
        .from(adminMfaFactors)
        .where(eq(adminMfaFactors.adminId, adminId));
      const issued = await access.sessions.issue({
        adminId,
        mfaFactorId: factor!.id,
        idleMinutes: 30,
      });
      cookie = sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(
        ';',
      )[0]!;

      // P-1464: a holds admin, users.read and privacy.legal_holds everywhere, freshly stepped up
      // (`privacy.legal_holds` is requires_reauth).
      const holdsAdmin = await withAdminTx(adminDb, async (tx) => {
        const [role] = await tx
          .insert(adminRoles)
          .values({
            key: `t_mprivacy_holds_${letters}`,
            name: 'Test holds reader',
            description: 'Member 360 legal holds test role',
          })
          .returning({ id: adminRoles.id });
        roleIds.push(role!.id);
        await tx.insert(adminRolePermissions).values([
          { roleId: role!.id, permissionKey: 'users.read' },
          { roleId: role!.id, permissionKey: 'privacy.legal_holds' },
        ]);
        const [user] = await tx
          .insert(adminUsers)
          .values({
            email: `m360p.holds.${run}@1minit.com`,
            fullName: 'Synthetic Holds Reader',
            displayName: 'Holds',
            status: 'active',
            passwordHash: 'synthetic-not-a-real-hash',
            passwordSetAt: new Date(),
          })
          .returning({ id: adminUsers.id });
        await tx
          .insert(adminUserRoles)
          .values({ adminId: user!.id, roleId: role!.id, scopeKind: 'global' });
        await tx.insert(adminMfaFactors).values({
          adminId: user!.id,
          kind: 'totp',
          label: 'test',
          totpSecretEnc: new Uint8Array([1]),
          confirmedAt: new Date(),
        });
        return user!.id;
      });
      admins.push(holdsAdmin);
      const [holdsFactor] = await adminDb.db
        .select({ id: adminMfaFactors.id })
        .from(adminMfaFactors)
        .where(eq(adminMfaFactors.adminId, holdsAdmin));
      const holdsSession = await access.sessions.issue({
        adminId: holdsAdmin,
        mfaFactorId: holdsFactor!.id,
        idleMinutes: 30,
      });
      await withAdminTx(adminDb, (tx) =>
        tx
          .update(adminSessions)
          .set({ reauthAt: new Date() })
          .where(eq(adminSessions.id, holdsSession.sessionId)),
      );
      holdsCookie = sessionCookie(
        'local',
        holdsSession.token,
        new Date(Date.now() + 3_600_000),
      ).split(';')[0]!;

      ada = await makeMember('ada');
      bola = await makeMember('bola');
      carl = await makeMember('carl');

      // Bola reports Ada; Ada and Bola share a conversation; Carl is in neither.
      const [report] = await owner<{ id: string }[]>`
        INSERT INTO reports (reporter_id, reported_user_id, subject_type, context, reason_key,
                             severity, sla_due_at)
        VALUES (${bola}::uuid, ${ada}::uuid, 'user', 'spec_profile', 'fake', 2,
                now() + interval '1 day')
        RETURNING id::text AS id`;
      const [low, high] = [ada, bola].sort();
      const [conversation] = await owner<{ id: string }[]>`
        INSERT INTO conversations (kind, user_a, user_b, state)
        VALUES ('direct_spec', ${low!}::uuid, ${high!}::uuid, 'open')
        RETURNING id::text AS id`;
      await owner`
        INSERT INTO conversation_participants (conversation_id, user_id)
        VALUES (${conversation!.id}::uuid, ${ada}::uuid), (${conversation!.id}::uuid, ${bola}::uuid)`;
      const hold = async (
        kind: 'user' | 'report' | 'conversation',
        scopeId: string,
        status: 'pending_approval' | 'live' | 'released',
        placedMinutesAgo: number,
      ) => {
        const [row] = await owner<{ public_ref: string }[]>`
          INSERT INTO legal_holds (scope_kind, scope_id, reason, reference, requested_by,
                                   placed_at, review_at, status, released_at, released_by)
          VALUES (${kind}, ${scopeId}::uuid, ${HOLD_REASON}, ${`REF-${run}`}, ${holdsAdmin}::uuid,
                  now() - make_interval(mins => ${placedMinutesAgo}::int),
                  now() + interval '90 days', ${status},
                  ${status === 'released' ? owner`now()` : null},
                  ${status === 'released' ? holdsAdmin : null}::uuid)
          RETURNING public_ref`;
        return row!.public_ref;
      };
      holdRef.adaUser = await hold('user', ada, 'pending_approval', 4);
      holdRef.report = await hold('report', report!.id, 'live', 3);
      holdRef.conversation = await hold('conversation', conversation!.id, 'released', 2);
      holdRef.bolaUser = await hold('user', bola, 'live', 1);
      const logger = createLogger('error');
      const base = testAppDeps();
      app = createApp({
        ...base,
        surfaces: {
          ...base.surfaces,
          auth: {
            ...base.surfaces.auth,
            member: createMemberGuards(ports),
            admin: createAdminGuards(access.ports),
          },
          adminAccess: { readMe: access.readMe },
          memberSetup: createMemberSetupModule({ database: memberDb, logger, appEnv: 'local' }),
          memberExports: createMemberExports({
            store: postgresMemberExportStore(memberDb),
            sign: null,
            linkSeconds: 300,
          }),
          memberPrivacyRequests: postgresMemberPrivacyRequests(memberDb),
          // The re-auth window is open (password) and no session is live: enough for the route.
          memberDeletion: createMemberDeletion({
            store: postgresMemberDeletionStore(memberDb, () => Promise.resolve([])),
            sessions: {
              reauthMethod: () => Promise.resolve('password'),
              deny: () => Promise.resolve(),
            },
            logger,
            statusChanged: () => Promise.resolve(),
          }),
          member360: { reads: createMember360Store(adminDb) },
        },
      });

      // What each member does, through the member routes.
      for (const [memberId, action] of [
        [ada, 'granted'],
        [ada, 'withdrawn'],
        [bola, 'granted'],
      ] as const) {
        const res = await asMember(memberId, 'POST', '/consents', {
          kind: 'location',
          action,
          screen_code: 'C6',
        });
        expect(res.status, await res.clone().text()).toBeLessThan(300);
      }
      for (const memberId of [ada, bola]) {
        const exported = await asMember(memberId, 'POST', '/me/export');
        expect(exported.status, await exported.clone().text()).toBeLessThan(300);
        const asked = await asMember(memberId, 'POST', '/me/privacy-requests', { kind: 'access' });
        expect(asked.status, await asked.clone().text()).toBeLessThan(300);
      }
      const deleted = await asMember(ada, 'POST', '/me/deletion', {
        reasons: ['met'],
        story_opt_in: false,
      });
      expect(deleted.status, await deleted.clone().text()).toBeLessThan(300);
    }, 60_000);

    afterAll(async () => {
      // Clean-up only: consent_records is append-only, so the triggers are off for it.
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM account_deletions WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM data_export_requests WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM privacy_requests WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM legal_holds WHERE reason = ${HOLD_REASON}`;
        await tx`DELETE FROM reports WHERE reporter_id = ANY(${members}::uuid[]) OR reported_user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM users WHERE id = ANY(${members}::uuid[])`;
      });
      await withSharedTablesLock(
        () =>
          withAdminTx(adminDb, async (tx) => {
            await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
            await tx
              .update(adminSessions)
              .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
              .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
            await tx
              .delete(adminRolePermissions)
              .where(inArray(adminRolePermissions.roleId, roleIds));
            await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
          }),
        adminUrl,
      );
      await owner.end();
      await memberDb.close?.();
      await adminDb.close?.();
    });

    test('consents: the location consent as the member left it, withdrawn, and its history newest first, masked', async () => {
      const { text, body } = await tab(ada, 'consents');
      const current = body.sections.current!.items.filter((row) => row.kind === 'location');
      expect(current).toHaveLength(1);
      expect(current[0]).toMatchObject({ kind: 'location', action: 'withdrawn' });
      const history = body.sections.history!.items.filter((row) => row.kind === 'location');
      expect(history.map((row) => row.action)).toEqual(['withdrawn', 'granted']);
      expect(history.map((row) => row.screen_code)).toEqual(['C6', 'C6']);
      for (const row of history) {
        // Masked as the contract declares: the member's address never reads in full.
        expect(String(row.ip ?? '')).not.toContain('203.0.113.31');
        expect(String(row.user_agent ?? '')).not.toBe('m360-privacy-member');
      }
      expect(text).not.toContain(bola);
    });

    test('data requests: the export, the deletion with its state and the request, as the member made them', async () => {
      const { text, body } = await tab(ada, 'data-requests');
      const exports = body.sections.exports!.items;
      expect(exports).toHaveLength(1);
      expect(exports[0]).toMatchObject({ status: 'requested', downloaded_at: null });
      const deletions = body.sections.deletions!.items;
      expect(deletions).toHaveLength(1);
      expect(deletions[0]).toMatchObject({
        status: 'scheduled',
        cancelled_at: null,
        executed_at: null,
        objects_pending: 0,
      });
      // The grace: scheduled 14 days after the request (DELETION_GRACE_DAYS).
      const scheduled = Date.parse(String(deletions[0]!.scheduled_for));
      const requested = Date.parse(String(deletions[0]!.requested_at));
      expect(Math.round((scheduled - requested) / 86_400_000)).toBe(14);
      const requests = body.sections.privacy_requests!.items;
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ kind: 'access', status: 'open', completed_at: null });
      expect(String(requests[0]!.public_ref)).toMatch(/^PR-\d+$/);
      // users.read sees state and dates; the request's detail needs privacy.requests (P-1042).
      expect(requests[0]!.detail).toBeNull();
      expect(text).not.toContain(bola);
    });

    test("another member's rows stay theirs: Bola's tabs have no deletion and their own request", async () => {
      const { body } = await tab(bola, 'data-requests');
      expect(body.sections.deletions!.items).toEqual([]);
      expect(body.sections.exports!.items).toHaveLength(1);
      expect(body.sections.privacy_requests!.items).toHaveLength(1);
      const consents = await tab(bola, 'consents');
      expect(
        consents.body.sections.current!.items.find((row) => row.kind === 'location'),
      ).toMatchObject({ action: 'granted' });
    });

    test('legal holds (P-1464): left out for users.read alone, even when asked for by name', async () => {
      const whole = await tab(ada, 'data-requests');
      expect(whole.body.sections).not.toHaveProperty('legal_holds');
      expect(Object.keys(whole.body.sections).sort()).toEqual([
        'deletions',
        'exports',
        'privacy_requests',
      ]);
      const named = await tab(ada, 'data-requests', cookie, '?section=legal_holds');
      expect(named.body.sections).toEqual({});
      for (const ref of Object.values(holdRef)) expect(whole.text).not.toContain(ref);
    });

    test('legal holds (P-1464): every hold covering the member, newest first, with its kind and state, never its reason', async () => {
      const { text, body } = await tab(ada, 'data-requests', holdsCookie);
      const holds = body.sections.legal_holds!.items;
      expect(
        holds.map((row) => [row.public_ref, row.scope_kind, row.status, row.released_at === null]),
      ).toEqual([
        [holdRef.conversation, 'conversation', 'released', false],
        [holdRef.report, 'report', 'live', true],
        [holdRef.adaUser, 'user', 'pending_approval', true],
      ]);
      for (const row of holds) {
        expect(Object.keys(row).sort()).toEqual([
          'id',
          'placed_at',
          'public_ref',
          'released_at',
          'review_at',
          'scope_kind',
          'status',
        ]);
      }
      expect(text).not.toContain(HOLD_REASON);
      expect(text).not.toContain(`REF-${run}`);
      expect(text).not.toContain(holdRef.bolaUser);
      // The other sections are there as for users.read.
      expect(body.sections.privacy_requests!.items).toHaveLength(1);
    });

    test('legal holds (P-1464): the reporter and the other participant are covered too; a member in nothing has none', async () => {
      const bolaHolds = (await tab(bola, 'data-requests', holdsCookie)).body.sections.legal_holds!;
      expect(bolaHolds.items.map((row) => row.public_ref)).toEqual([
        holdRef.bolaUser,
        holdRef.conversation,
        holdRef.report,
      ]);
      const carlHolds = (await tab(carl, 'data-requests', holdsCookie)).body.sections.legal_holds!;
      expect(carlHolds.items).toEqual([]);
      const named = await tab(carl, 'data-requests', holdsCookie, '?section=legal_holds');
      expect(Object.keys(named.body.sections)).toEqual(['legal_holds']);
    });
  },
);
