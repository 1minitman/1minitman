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
import { createAdminGuards, createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { postgresHelpStore } from '../help';
import { postgresSupportStore } from '../support';
import { createMember360Store } from './index';

// MOD-14-ADM-05 (P-0895; ruling R6; TRX-670) on PostgreSQL: the Member 360 Support tab read
// against real data, i.e. rows the member wrote through MOD-14's own member routes (rather than
// the INSERTs of `member-360-03b`): tickets opened and reused through `POST /v1/support/tickets`,
// one solved by an agent, feedback through `POST /v1/feedback`, and helpful / not helpful votes
// through `POST /v1/help/articles/{slug}/vote`. A support admin's `GET
// /admin/v1/members/{id}/support` then shows each, as the member wrote it, in the tab's strict
// schema; an in-app ticket has no contact address; a vote never carries a device hash; another
// member's rows never appear. A ticket on channel `safety` is not made by a member route (its
// visibility is P-0641's tests). Everything carries this run's id and is removed afterwards.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

type Json = Record<string, unknown>;
interface SupportTab {
  tab: string;
  sections: Record<'tickets' | 'feedback' | 'help_votes', { items: Json[] }>;
}

describe.skipIf(!memberUrl || !adminUrl || !ownerUrl)(
  'Member 360 Support tab on real MOD-14 data (P-0895)',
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
    const articles: string[] = [];
    let category = 0;
    let editor = '';
    let cookie = '';
    let ada = '';
    let bola = '';
    let helpfulArticle = '';
    let unhelpfulArticle = '';

    // The bearer token is the member's id: enough for a test of the routes behind the guard.
    const ports: MemberAuthPorts = {
      tokens: {
        verify: (token) =>
          Promise.resolve({ memberId: token, sessionId: token, clientKind: 'app' }),
      },
      denyList: { isDenied: () => Promise.resolve(false) },
      recentAuth: { isRecent: () => Promise.resolve(false) },
      accountStatus: { statusOf: () => Promise.resolve('active') },
    };

    const makeMember = async (label: string) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO users (email, country)
        VALUES (${`m360s.${label}.${run}@example.test`}, 'NG') RETURNING id::text AS id`;
      members.push(row!.id);
      return row!.id;
    };

    /** A published English article (its live revision written by the workflow triggers). */
    const publish = async (name: string) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO help_articles (category_id, slug, locale, title, status, approved_by,
                                   last_reviewed_at)
        VALUES (${category}, ${`t-${run}-${name}`}, 'en', ${`Article ${name}`}, 'published',
                ${editor}::uuid, now())
        RETURNING id::text AS id`;
      articles.push(row!.id);
      return row!.id;
    };

    const asMember = (memberId: string, method: string, path: string, body: unknown) =>
      app.request(`/v1${path}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${memberId}` },
        body: JSON.stringify(body),
      });

    const supportTab = async (memberId: string) => {
      const res = await app.request(`/admin/v1/members/${memberId}/support`, {
        headers: { cookie, 'cf-connecting-ip': '203.0.113.21', 'user-agent': 'm360-support' },
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      return { text, body: JSON.parse(text) as SupportTab };
    };

    beforeAll(async () => {
      memberDb = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 4 });
      adminDb = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 4 });
      owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
      access = createAdminAccess({ appEnv: 'local', database: adminDb });

      const [e] = await owner<{ id: string }[]>`
        INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
        VALUES (${`m360s.editor.${run}@1minit.com`}, 'Synthetic Editor', 'Editor', 'active',
                'not-a-real-hash')
        RETURNING id::text AS id`;
      editor = e!.id;
      admins.push(editor);
      const [c] = await owner<{ id: number }[]>`
        INSERT INTO help_categories (key, title_key, icon, sort)
        VALUES (${`t_${run}`}, 'help.test', 'info', 9) RETURNING id`;
      category = c!.id;
      helpfulArticle = await publish('helpful');
      unhelpfulArticle = await publish('unhelpful');

      // A support admin: users.read and support.tickets, everywhere.
      const adminId = await withAdminTx(adminDb, async (tx) => {
        const [role] = await tx
          .insert(adminRoles)
          .values({
            key: `t_msupport_${letters}`,
            name: 'Test support',
            description: 'Member 360 Support tab test role',
          })
          .returning({ id: adminRoles.id });
        roleIds.push(role!.id);
        for (const permissionKey of ['users.read', 'support.tickets']) {
          await tx.insert(adminRolePermissions).values({ roleId: role!.id, permissionKey });
        }
        const [user] = await tx
          .insert(adminUsers)
          .values({
            email: `m360s.support.${run}@1minit.com`,
            fullName: 'Synthetic Support',
            displayName: 'Support',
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

      ada = await makeMember('ada');
      bola = await makeMember('bola');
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
          memberSupport: postgresSupportStore(memberDb),
          memberHelp: postgresHelpStore(memberDb),
          member360: { reads: createMember360Store(adminDb) },
        },
      });
    }, 60_000);

    afterAll(async () => {
      // Clean-up only: content_revisions is append-only, so the triggers are off for it.
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM help_article_votes WHERE article_id = ANY(${articles}::uuid[])`;
        await tx`DELETE FROM support_client_ids WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM feedback WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM support_tickets WHERE user_id = ANY(${members}::uuid[])`;
        await tx`DELETE FROM help_articles WHERE id = ANY(${articles}::uuid[])`;
        await tx`DELETE FROM content_revisions
                  WHERE entity_type = 'help_articles' AND entity_id = ANY(${articles}::text[])`;
        await tx`DELETE FROM help_categories WHERE id = ${category}`;
        await tx`DELETE FROM users WHERE id = ANY(${members}::uuid[])`;
      });
      await owner`DELETE FROM admin_users WHERE id = ${editor}::uuid`;
      await withSharedTablesLock(
        () =>
          withAdminTx(adminDb, async (tx) => {
            const others = admins.filter((id) => id !== editor);
            await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, others));
            await tx
              .update(adminSessions)
              .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
              .where(and(inArray(adminSessions.adminId, others), isNull(adminSessions.revokedAt)));
            await tx
              .delete(adminRolePermissions)
              .where(inArray(adminRolePermissions.roleId, roleIds));
            await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
          }),
        adminUrl,
      );
      await owner.end();
      await memberDb.close();
      await adminDb.close();
    });

    test('tickets, feedback and votes written through the member routes show on the tab', async () => {
      // Ada writes to support; a second message reuses her open ticket.
      const first = await asMember(ada, 'POST', '/support/tickets', {
        client_id: crypto.randomUUID(),
        body: 'I was charged twice',
        topic_key: 'billing',
      });
      expect(first.status).toBe(201);
      const opened = (await first.json()) as { ticket: { id: string; public_ref: string } };
      const again = await asMember(ada, 'POST', '/support/tickets', {
        client_id: crypto.randomUUID(),
        body: 'Still charged twice',
      });
      expect(((await again.json()) as { reused: boolean }).reused).toBe(true);
      // An agent solves it; her next question opens a new ticket, from a help article.
      await owner`UPDATE support_tickets SET status = 'solved', solved_at = now()
                   WHERE id = ${opened.ticket.id}::uuid`;
      const second = await asMember(ada, 'POST', '/support/tickets', {
        client_id: crypto.randomUUID(),
        body: 'How do I hide my profile?',
        topic_key: 'privacy',
        help_article_id: unhelpfulArticle,
      });
      expect(second.status).toBe(201);
      const next = (await second.json()) as { ticket: { id: string; public_ref: string } };

      // Feedback, sent twice under one client id: recorded once.
      const feedbackId = crypto.randomUUID();
      const feedback = {
        client_id: feedbackId,
        rating: 4,
        text: `Smooth sign-up ${letters}`,
        screen_code: 'H1',
        platform: 'android',
        app_version: '1.4.0',
      };
      expect((await asMember(ada, 'POST', '/feedback', feedback)).status).toBe(204);
      expect((await asMember(ada, 'POST', '/feedback', feedback)).status).toBe(204);

      // Votes: helpful on one article; not helpful (then chat opened) on the other, changed once.
      const vote = (slug: string, body: Json) =>
        asMember(ada, 'POST', `/help/articles/t-${run}-${slug}/vote?locale=en`, body);
      expect((await vote('helpful', { helpful: true })).status).toBeLessThan(300);
      expect((await vote('unhelpful', { helpful: true })).status).toBeLessThan(300);
      expect((await vote('unhelpful', { helpful: false, opened_chat: true })).status).toBeLessThan(
        300,
      );

      // Bola's own rows, which Ada's tab must never show.
      await asMember(bola, 'POST', '/support/tickets', {
        client_id: crypto.randomUUID(),
        body: 'Bola needs help',
      });
      await asMember(bola, 'POST', '/feedback', { client_id: crypto.randomUUID(), rating: 1 });
      await asMember(bola, 'POST', `/help/articles/t-${run}-helpful/vote?locale=en`, {
        helpful: false,
      });

      const { text, body } = await supportTab(ada);
      const parsed = MEMBER_360_TAB_SCHEMAS.support.safeParse(body);
      expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
      const { tickets, feedback: feedbackRows, help_votes: votes } = body.sections;

      // Newest first: the open ticket from the article, then the solved one.
      expect(
        tickets.items.map((row) => [
          row.public_ref,
          row.channel,
          row.topic_key,
          row.help_article_id,
          row.status,
          row.contact_email,
        ]),
      ).toEqual([
        [next.ticket.public_ref, 'in_app_chat', 'privacy', unhelpfulArticle, 'pending_agent', null],
        [opened.ticket.public_ref, 'in_app_chat', 'billing', null, 'solved', null],
      ]);
      expect(tickets.items[1]!.solved_at).toEqual(expect.any(String));

      expect(feedbackRows.items).toHaveLength(1);
      expect(feedbackRows.items[0]).toMatchObject({
        rating: 4,
        text: `Smooth sign-up ${letters}`,
        screen_code: 'H1',
        platform: 'android',
        app_version: '1.4.0',
      });

      const byArticle = Object.fromEntries(
        votes.items.map((row) => [row.article_id as string, [row.helpful, row.opened_chat]]),
      );
      expect(byArticle).toEqual({
        [helpfulArticle]: [true, false],
        [unhelpfulArticle]: [false, true],
      });
      for (const row of votes.items) expect(Object.keys(row)).not.toContain('anon_device_hash');

      // Never Bola's rows, nor a message's text (the tab lists tickets, not their messages).
      expect(text).not.toContain('Bola needs help');
      expect(text).not.toContain('I was charged twice');
      expect(feedbackRows.items.map((row) => row.rating)).not.toContain(1);
    });

    test("another member's tab shows only their own rows", async () => {
      const { body } = await supportTab(bola);
      expect(body.sections.tickets.items).toHaveLength(1);
      expect(body.sections.tickets.items[0]).toMatchObject({ status: 'pending_agent' });
      expect(body.sections.feedback.items.map((row) => row.rating)).toEqual([1]);
      expect(body.sections.help_votes.items.map((row) => [row.article_id, row.helpful])).toEqual([
        [helpfulArticle, false],
      ]);
    });
  },
);
