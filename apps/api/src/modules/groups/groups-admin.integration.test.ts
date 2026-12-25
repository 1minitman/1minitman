import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { ProblemError } from '../../platform/errors';
import {
  postgresGroupsAdminStore,
  postgresGroupsManageStore,
  type GroupsAdminActor,
} from './index';

// MOD-12-API-09 (P-0584; plan §4.1 admin table, rules 21–22; GAP-MOD12-10, -20, -22; TRX-369) on
// PostgreSQL through the admin API login. Scope by the group's country (its city's, else its
// owner's) and city, 404 outside it; approve, pause, resume and remove with the review case and the
// ledger, N32 to the owner and the audit row with the reason; transfer to an active admin never
// across a block; a rename request back to review; a member removed by staff; counts, never a body.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const memberUrl = process.env.DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);
const letters = (text: string) => text.replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!);

describe.skipIf(!adminUrl || !ownerUrl || !memberUrl)(
  'A18 Groups through the admin API login',
  () => {
    let database: Database;
    let members: Database;
    let owner: postgres.Sql;
    const users: string[] = [];
    let adminId = '';
    let n = 0;
    let ngCity = 0;
    let otherNgCity = 0;

    beforeAll(async () => {
      database = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
      members = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 2 });
      owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
      const [admin] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
      VALUES (${`groups.${run}@1minit.com`}, 'Synthetic Moderator', 'Groups mod', 'active',
              'synthetic-not-a-real-hash', now())
      RETURNING id::text AS id`;
      adminId = admin!.id;
      const cities = await owner<{ id: number }[]>`
      SELECT id FROM cities WHERE country = 'NG' ORDER BY id LIMIT 2`;
      ngCity = cities[0]!.id;
      otherNgCity = cities[1]!.id;
      global = actorOf([{ kind: 'global', value: null }]);
    });
    afterAll(async () => {
      if (users.length > 0) {
        const groups = owner`SELECT id FROM groups WHERE owner_id = ANY(${users}::uuid[])
                           OR id IN (SELECT group_id FROM group_members WHERE user_id = ANY(${users}::uuid[]))`;
        await owner`DELETE FROM notifications WHERE user_id = ANY(${users}::uuid[])`;
        await owner`DELETE FROM meetup_rsvps WHERE user_id = ANY(${users}::uuid[])`;
        await owner`DELETE FROM meetups WHERE created_by = ANY(${users}::uuid[])`;
        await owner`DELETE FROM group_members WHERE group_id IN (${groups})`;
        await owner`DELETE FROM groups WHERE owner_id = ANY(${users}::uuid[])`;
        await owner`DELETE FROM blocks WHERE blocker_id = ANY(${users}::uuid[])`;
        await owner`DELETE FROM profiles WHERE user_id = ANY(${users}::uuid[])`;
        await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${users}::uuid[])`;
        await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
      }
      // The audit rows, the ledger rows and the review cases they point at stay (insert-only); the
      // synthetic users stay with them.
      await owner.end();
      await database.close();
      await members.close();
    });

    const actorOf = (
      scopes: GroupsAdminActor['scopes'],
      reason = 'Checked by staff',
    ): GroupsAdminActor => ({
      context: { actorKind: 'admin', adminId, permissionKey: 'groups.moderate', reason },
      adminId,
      scopes,
    });
    // Built in beforeAll, once the admin's id exists.
    let global: GroupsAdminActor;
    const person = async (country = 'NG') => {
      n += 1;
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country, status, first_name)
      VALUES (${`gadm.${run}.${n}@example.test`}, ${country}, 'active', 'Ivy')
      RETURNING id::text AS id`;
      users.push(row!.id);
      await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}, ${letters(`Adm${run}`).slice(0, 12) + letters(String(n))},
              DATE '1995-01-01', 'woman', 'men', 'long_term')`;
      await setMemberRoleForTest(row!.id, { role: 'ACTIVE', grant: { source: 'badge' } }, ownerUrl);
      return row!.id;
    };
    const group = async (
      ownerId: string,
      options: { status?: string; city?: number | null; name?: string } = {},
    ) => {
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, join_rule, city_id, guidelines_accepted_at)
      VALUES (${ownerId}, ${options.name ?? letters(`Staff ${run} ${n}`)}, ${options.status ?? 'pending_review'},
              'public', ${options.city ?? null}, now())
      RETURNING id::text AS id`;
      await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${row!.id}, ${ownerId}, 'owner', 'active', now())`;
      await owner`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country, priority, status,
                                    sla_due_at)
      SELECT 'group_review', ${ownerId}, 'groups', ${row!.id}, u.country, 3, 'queued', now() + interval '1 day'
        FROM users u WHERE u.id = ${ownerId}`;
      return row!.id;
    };
    const join = async (groupId: string, userId: string, role = 'member') => {
      await owner`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${groupId}, ${userId}, ${role}, 'active', now())`;
      await owner`UPDATE groups SET member_count = member_count + 1 WHERE id = ${groupId}`;
    };
    const s = () => postgresGroupsAdminStore(database);
    const problem = (pending: Promise<unknown>) =>
      pending.then(
        () => 'ok',
        (error: unknown) => (error instanceof ProblemError ? error.code : 'thrown'),
      );
    const audits = async (groupId: string) =>
      (
        await owner<{ action: string; reason: string | null }[]>`
        SELECT action, reason FROM admin_audit_log
         WHERE target_type = 'group' AND target_id = ${groupId} ORDER BY id`
      ).map((r) => `${r.action}:${r.reason}`);

    test('scope (rule 21): global, the country (city, else owner), the city; out of scope is 404 and not listed', async () => {
      const ng = await person('NG');
      const gh = await person('GH');
      const inCity = await group(ng, { city: ngCity });
      const noCity = await group(ng);
      const ghana = await group(gh);
      const otherCity = await group(ng, { city: otherNgCity });
      const nigeria = actorOf([{ kind: 'country', value: 'NG' }]);
      const city = actorOf([{ kind: 'city', value: String(ngCity) }]);
      const none = actorOf([{ kind: 'queue', value: 'x' }]);
      const listed = async (actor: GroupsAdminActor) =>
        (
          (await s().list(actor, {
            status: 'pending_review',
            has_reports: undefined,
          } as never)) as {
            items: { id: string }[];
          }
        ).items
          .map((i) => i.id)
          .filter((id) => [inCity, noCity, ghana, otherCity].includes(id));
      expect({
        global: (await listed(global)).length,
        nigeria: [
          (await listed(nigeria)).length,
          await problem(s().detail(nigeria, ghana)),
          await problem(s().detail(nigeria, noCity)),
        ],
        city: [
          await listed(city),
          await problem(s().detail(city, otherCity)),
          await problem(s().act(city, otherCity, 'pause')),
        ],
        none: [await listed(none), await problem(s().detail(none, inCity))],
      }).toEqual({
        global: 4,
        nigeria: [3, 'not_found', 'ok'],
        city: [[inCity], 'not_found', 'not_found'],
        none: [[], 'not_found'],
      });
    });

    test('the list page is groups.admin_page_size, read per list (P-1007)', async () => {
      const ng = await person('NG');
      await group(ng);
      await group(ng);
      let size = 1;
      const store = postgresGroupsAdminStore(database, () => size);
      const list = () =>
        store.list(global, {
          status: 'pending_review',
          has_reports: undefined,
        } as never) as Promise<{
          items: unknown[];
          has_more: boolean;
        }>;
      const one = await list();
      size = 2;
      const two = await list();
      expect([one.items.length, one.has_more, two.items.length]).toEqual([1, true, 2]);
    });

    test('P-0887: a row names its city (city_name), null without one', async () => {
      const ng = await person('NG');
      const inCity = await group(ng, { city: ngCity });
      const noCity = await group(ng);
      const [city] = await owner<{ name: string }[]>`SELECT name FROM cities WHERE id = ${ngCity}`;
      const rows = (
        (await s().list(global, { status: 'pending_review', has_reports: undefined } as never)) as {
          items: { id: string; city_id: number | null; city_name: string | null }[];
        }
      ).items.filter((i) => i.id === inCity || i.id === noCity);
      expect(
        Object.fromEntries(
          rows.map((r) => [r.id === inCity ? 'inCity' : 'noCity', [r.city_id, r.city_name]]),
        ),
      ).toEqual({ inCity: [ngCity, city!.name], noCity: [null, null] });
    });

    test("0179: a staff pause is staff's to lift; the owner's own pause stays the owner's", async () => {
      const ownerId = await person();
      const g = await group(ownerId, { status: 'active' });
      const removedLater = await group(ownerId, { status: 'active' });
      const manage = postgresGroupsManageStore(members);
      const state = async (groupId: string) => {
        const [row] = await owner<{ status: string; by: string | null; v: string }[]>`
        SELECT status::text AS status, paused_by_admin::text AS by,
               ((extract(epoch FROM updated_at) * 1000000)::bigint)::text AS v
          FROM groups WHERE id = ${groupId}`;
        return row!;
      };
      const edit = async (changes: Record<string, unknown>) => {
        const out = await manage.update(ownerId, g, (await state(g)).v, changes as never);
        return out.ok ? 'ok' : out.refusal;
      };
      const staffPause = await problem(s().act(global, g, 'pause'));
      const held = await state(g);
      const ownerResume = await edit({ status: 'active' });
      const ownerRename = await edit({ name: letters(`Renamed ${run}`) });
      const ownerDescribe = await edit({ description: 'Still here' });
      const ownerRepeat = await edit({ status: 'paused' });
      // A bare UPDATE (no WHERE: only an UPDATE policy could let it through) in the owner's own
      // member session: row security gives app_api no write on groups, so the pause stands.
      let bare = -1;
      await owner
        .begin(async (tx) => {
          await tx`SELECT set_config('app.user_id', ${ownerId}, true)`;
          await tx.unsafe('SET LOCAL ROLE app_api');
          const changed = await tx`UPDATE groups SET paused_by_admin = NULL, status = 'active'`;
          bare = changed.count;
        })
        .catch(() => undefined);
      const stillHeld = await state(g);
      const staffResume = await problem(s().act(global, g, 'resume'));
      const lifted = await state(g);
      const ownPause = await edit({ status: 'paused' });
      const ownPaused = await state(g);
      const ownResume = await edit({ status: 'active' });
      const afterOwnResume = (await state(g)).status;
      // Staff may hold a group the owner already paused (api-coordinator, 16 Dec 2026): the marker
      // is set, the owner can no longer lift it, and a second staff pause is refused.
      await edit({ status: 'paused' });
      const overOwn = await problem(s().act(global, g, 'pause'));
      const heldOverOwn = await state(g);
      const ownerResumeOverStaff = await edit({ status: 'active' });
      const pauseHeld = await problem(s().act(global, g, 'pause'));
      // A rename request clears the marker: the group goes to review, and the owner may rename.
      await s().requestRename(global, g, 'groups.review.rename');
      const toReview = await state(g);
      const ownerRenames = await edit({ name: letters(`Renamed ${run} b`) });
      await problem(s().act(global, removedLater, 'pause'));
      await problem(s().act(global, removedLater, 'remove'));
      expect({
        staffPause,
        held: [held.status, held.by],
        ownerResume,
        ownerRename,
        ownerDescribe,
        ownerRepeat,
        bare,
        stillHeld: [stillHeld.status, stillHeld.by],
        staffResume,
        lifted: [lifted.status, lifted.by],
        ownPause,
        ownPaused: [ownPaused.status, ownPaused.by],
        ownResume,
        afterOwnResume,
        overOwn,
        heldOverOwn: [heldOverOwn.status, heldOverOwn.by],
        ownerResumeOverStaff,
        pauseHeld,
        toReview: [toReview.status, toReview.by],
        ownerRenames,
        removed: [(await state(removedLater)).status, (await state(removedLater)).by],
      }).toEqual({
        staffPause: 'ok',
        held: ['paused', adminId],
        ownerResume: 'paused by staff',
        ownerRename: 'paused by staff',
        ownerDescribe: 'ok',
        ownerRepeat: 'ok',
        bare: 0,
        stillHeld: ['paused', adminId],
        staffResume: 'ok',
        lifted: ['active', null],
        ownPause: 'ok',
        ownPaused: ['paused', null],
        ownResume: 'ok',
        afterOwnResume: 'active',
        overOwn: 'ok',
        heldOverOwn: ['paused', adminId],
        ownerResumeOverStaff: 'paused by staff',
        pauseHeld: 'illegal_state',
        toReview: ['pending_review', null],
        ownerRenames: 'ok',
        removed: ['removed', null],
      });
    });

    test('approve, pause, resume, remove: the states, the case and the ledger, N32 to the owner, the audit with the reason', async () => {
      const ownerId = await person();
      const g = await group(ownerId);
      const removedLater = await group(ownerId);
      const approved = await problem(
        s().act(actorOf([{ kind: 'global', value: null }], 'Looks fine'), g, 'approve'),
      );
      const again = await problem(s().act(global, g, 'approve'));
      const resumeActive = await problem(s().act(global, g, 'resume'));
      const paused = await problem(s().act(global, g, 'pause'));
      const pauseAgain = await problem(s().act(global, g, 'pause'));
      const resumed = await problem(s().act(global, g, 'resume'));
      const removed = await problem(s().act(global, removedLater, 'remove'));
      const removeAgain = await problem(s().act(global, removedLater, 'remove'));
      const cases = await owner<{ source: string; status: string; decision: string | null }[]>`
      SELECT source_id::text AS source, status::text AS status, decision::text AS decision
        FROM moderation_cases WHERE source_table = 'groups' AND source_id IN (${g}, ${removedLater})`;
      const ledger = await owner<{ action: string }[]>`
      SELECT action::text AS action FROM moderation_actions
       WHERE target_type = 'group' AND target_id IN (${g}, ${removedLater}) ORDER BY created_at`;
      const n32 = await owner<{ params: Record<string, string>; channel: string }[]>`
      SELECT params, channel::text AS channel FROM notifications
       WHERE user_id = ${ownerId} AND template_code = 'N32' ORDER BY channel::text`;
      expect({
        approved,
        again,
        resumeActive,
        paused,
        pauseAgain,
        resumed,
        removed,
        removeAgain,
        cases: Object.fromEntries(
          cases.map((c) => [c.source === g ? 'g' : 'removed', [c.status, c.decision]]),
        ),
        ledger: ledger.map((r) => r.action),
        n32: n32.map((r) => [r.channel, Object.keys(r.params).sort()]),
        audits: [await audits(g), await audits(removedLater)],
      }).toEqual({
        approved: 'ok',
        again: 'not_pending',
        resumeActive: 'illegal_state',
        paused: 'ok',
        pauseAgain: 'illegal_state',
        resumed: 'ok',
        removed: 'ok',
        removeAgain: 'illegal_state',
        cases: { g: ['decided', 'approve_group'], removed: ['decided', 'remove_group'] },
        ledger: ['approve_group', 'remove_group'],
        n32: [
          ['in_app', ['group', 'group_id']],
          ['push', ['group', 'group_id']],
        ],
        audits: [
          [
            'group.approve:Looks fine',
            'group.pause:Checked by staff',
            'group.resume:Checked by staff',
          ],
          ['group.remove:Checked by staff'],
        ],
      });
    });

    test('transfer to an active admin, never across a block; a rename request back to review; a member removed by staff', async () => {
      const ownerId = await person();
      const [admin, plain, blockedAdmin, attendee] = [
        await person(),
        await person(),
        await person(),
        await person(),
      ];
      const g = await group(ownerId, { status: 'active' });
      await join(g, admin, 'admin');
      await join(g, plain);
      await join(g, blockedAdmin, 'admin');
      await join(g, attendee);
      await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${blockedAdmin}, ${ownerId}, 'group')`;
      const [meetup] = await owner<{ id: string }[]>`
      INSERT INTO meetups (kind, title, created_by, venue_id, group_id, starts_at, ends_at, status)
      SELECT 'group', 'Book swap', ${ownerId}, v.id, ${g}, now() + interval '1 day',
             now() + interval '1 day 2 hours', 'scheduled'
        FROM venues v ORDER BY v.id LIMIT 1
      RETURNING id::text AS id`;
      await owner`INSERT INTO meetup_rsvps (meetup_id, user_id, status) VALUES (${meetup!.id}, ${attendee}, 'going')`;
      const [past] = await owner<{ id: string }[]>`
      INSERT INTO meetups (kind, title, created_by, venue_id, group_id, starts_at, ends_at, status)
      SELECT 'group', 'Last swap', ${ownerId}, v.id, ${g}, now() - interval '2 days',
             now() - interval '2 days' + interval '2 hours', 'scheduled'
        FROM venues v ORDER BY v.id LIMIT 1
      RETURNING id::text AS id`;
      await owner`INSERT INTO meetup_rsvps (meetup_id, user_id, status) VALUES (${past!.id}, ${attendee}, 'going')`;
      const gone = await group(ownerId, { status: 'removed' });
      await join(gone, admin, 'admin');
      const transferGone = await problem(s().transfer(global, gone, admin));
      const renameGone = await problem(s().requestRename(global, gone, 'groups.review.rename'));
      const toPlain = await problem(s().transfer(global, g, plain));
      const toBlocked = await problem(s().transfer(global, g, blockedAdmin));
      const toStranger = await problem(s().transfer(global, g, crypto.randomUUID()));
      const moved = (await s().transfer(global, g, admin)) as { owner_id: string };
      const roles = Object.fromEntries(
        (
          await owner<{ user_id: string; role: string }[]>`
          SELECT user_id::text AS user_id, role::text AS role FROM group_members
           WHERE group_id = ${g} AND user_id IN (${ownerId}, ${admin})`
        ).map((r) => [r.user_id === ownerId ? 'old' : 'new', r.role]),
      );
      const renamed = (await s().requestRename(global, g, 'groups.review.rename')) as {
        status: string;
        review_note_key: string;
      };
      const ownerOut = await problem(s().removeMember(global, g, admin));
      const removed = (await s().removeMember(global, g, attendee)) as {
        member_count: number;
      };
      const [row] = await owner<{ status: string; by_admin: boolean }[]>`
      SELECT status::text AS status, removed_by_admin IS NOT NULL AS by_admin FROM group_members
       WHERE group_id = ${g} AND user_id = ${attendee}`;
      const [rsvp] = await owner<{ status: string }[]>`
      SELECT status::text AS status FROM meetup_rsvps WHERE meetup_id = ${meetup!.id} AND user_id = ${attendee}`;
      const [pastRsvp] = await owner<{ status: string }[]>`
      SELECT status::text AS status FROM meetup_rsvps WHERE meetup_id = ${past!.id} AND user_id = ${attendee}`;
      const befores = await owner<
        { action: string; owner: string | null; status: string | null }[]
      >`
        SELECT action, before->>'owner_id' AS owner, before->>'status' AS status FROM admin_audit_log
         WHERE target_type = 'group' AND target_id = ${g} ORDER BY id`;
      const audience = await s().audience(g);
      expect({
        toPlain,
        toBlocked,
        toStranger,
        transferGone,
        renameGone,
        moved: moved.owner_id === admin,
        roles,
        renamed: [renamed.status, renamed.review_note_key],
        ownerOut,
        removed: [removed.member_count, row, rsvp?.status, pastRsvp?.status],
        befores: befores.map((b) => [
          b.action,
          b.owner === ownerId ? 'old owner' : b.owner,
          b.status,
        ]),
        audience: [audience?.status, audience?.members.length],
        audits: await audits(g),
      }).toEqual({
        toPlain: 'group_role_required',
        toBlocked: 'not_found',
        toStranger: 'not_found',
        transferGone: 'not_found',
        renameGone: 'not_found',
        moved: true,
        roles: { old: 'admin', new: 'owner' },
        renamed: ['pending_review', 'groups.review.rename'],
        ownerOut: 'owner_cannot_leave',
        removed: [4, { status: 'removed', by_admin: true }, 'cancelled', 'going'],
        befores: [
          ['group.transfer', 'old owner', null],
          ['group.reject_name', null, 'active'],
          ['group.member_remove', null, 'active'],
        ],
        audience: ['pending_review', 4],
        audits: [
          'group.transfer:Checked by staff',
          'group.reject_name:Checked by staff',
          'group.member_remove:Checked by staff',
        ],
      });
    });

    test('P-0738: reports of a group are counted and listed; removal decides their shared review case and resolves them; the creation case is untouched', async () => {
      const ownerId = await person();
      const [r1, r2] = [await person(), await person()];
      const g = await group(ownerId, {
        status: 'pending_review',
        name: letters(`Reported ${run}`),
      });
      expect(await problem(s().act(global, g, 'approve'))).toBe('ok');
      // Two reports of the group sharing one review case sourced on the first, as the member API
      // files them (safety report-subjects.integration.test.ts proves the joining).
      const report = async (by: string) => {
        const [row] = await owner<{ id: string }[]>`
          INSERT INTO reports (reporter_id, subject_type, subject_id, context, reason_key, severity,
                               sla_due_at)
          VALUES (${by}, 'group', ${g}, 'group_info', 'other', 2, now() + interval '1 day')
          RETURNING id::text AS id`;
        return row!.id;
      };
      const first = await report(r1);
      const second = await report(r2);
      const [kase] = await owner<{ id: string }[]>`
        INSERT INTO moderation_cases (kind, source_table, source_id, priority, status, sla_due_at)
        VALUES ('group_review', 'reports', ${first}, 2, 'queued', now() + interval '1 day')
        RETURNING id::text AS id`;
      await owner`UPDATE reports SET case_id = ${kase!.id} WHERE id IN (${first}, ${second})`;
      const detail = (await s().detail(global, g)) as Record<string, unknown>;
      const listed = (await s().list(global, { status: 'active', has_reports: true } as never)) as {
        items: { id: string }[];
      };
      expect(detail.report_count).toBe(2);
      expect(listed.items.map((i) => i.id)).toContain(g);

      expect(await problem(s().act(global, g, 'remove'))).toBe('ok');
      const cases = await owner<{ source: string; status: string; decision: string | null }[]>`
        SELECT source_table AS source, status::text AS status, decision::text AS decision
          FROM moderation_cases
         WHERE (source_table = 'groups' AND source_id = ${g}) OR id = ${kase!.id}
         ORDER BY source_table`;
      expect(cases.map((c) => ({ ...c }))).toEqual([
        // The creation review, decided at approval, keeps that decision.
        { source: 'groups', status: 'decided', decision: 'approve_group' },
        { source: 'reports', status: 'decided', decision: 'remove_group' },
      ]);
      const resolved = await owner<{ status: string; code: string | null }[]>`
        SELECT status::text AS status, resolution_code AS code FROM reports
         WHERE id IN (${first}, ${second})`;
      expect(resolved.map((r) => ({ ...r }))).toEqual([
        { status: 'actioned', code: 'remove_group' },
        { status: 'actioned', code: 'remove_group' },
      ]);
    });

    test('P-0746: keep a group and dismiss its reports: the report case decided dismiss, its reports dismissed, the ledger and the audit; none open is 409; the group and its creation case untouched', async () => {
      const ownerId = await person();
      const [r1, r2] = [await person(), await person()];
      const g = await group(ownerId, { status: 'pending_review', name: letters(`Kept ${run}`) });
      expect(await problem(s().act(global, g, 'approve'))).toBe('ok');
      expect(await problem(s().dismissReports(global, g))).toBe('illegal_state');
      const report = async (by: string) => {
        const [row] = await owner<{ id: string }[]>`
          INSERT INTO reports (reporter_id, subject_type, subject_id, context, reason_key, severity,
                               sla_due_at)
          VALUES (${by}, 'group', ${g}, 'group_info', 'other', 2, now() + interval '1 day')
          RETURNING id::text AS id`;
        return row!.id;
      };
      const first = await report(r1);
      const second = await report(r2);
      const [kase] = await owner<{ id: string }[]>`
        INSERT INTO moderation_cases (kind, source_table, source_id, priority, status, sla_due_at)
        VALUES ('group_review', 'reports', ${first}, 2, 'queued', now() + interval '1 day')
        RETURNING id::text AS id`;
      await owner`UPDATE reports SET case_id = ${kase!.id} WHERE id IN (${first}, ${second})`;

      const kept = actorOf([{ kind: 'global', value: null }], 'Nothing against the guidelines');
      expect(await problem(s().dismissReports(kept, g))).toBe('ok');
      const [state] = await owner<{ status: string }[]>`
        SELECT status::text AS status FROM groups WHERE id = ${g}`;
      expect(state!.status).toBe('active');
      const cases = await owner<{ source: string; status: string; decision: string | null }[]>`
        SELECT source_table AS source, status::text AS status, decision::text AS decision
          FROM moderation_cases
         WHERE (source_table = 'groups' AND source_id = ${g}) OR id = ${kase!.id}
         ORDER BY source_table`;
      expect(cases.map((c) => ({ ...c }))).toEqual([
        { source: 'groups', status: 'decided', decision: 'approve_group' },
        { source: 'reports', status: 'decided', decision: 'dismiss' },
      ]);
      const resolved = await owner<{ status: string }[]>`
        SELECT status::text AS status FROM reports WHERE id IN (${first}, ${second})`;
      expect(resolved.map((r) => r.status)).toEqual(['dismissed', 'dismissed']);
      const [ledger] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM moderation_actions
         WHERE case_id = ${kase!.id} AND action = 'dismiss' AND target_type = 'group'`;
      expect(ledger!.n).toBe(1);
      expect(await audits(g)).toContain('group.reports.dismiss:Nothing against the guidelines');
      // Nothing left open: a second call is 409, and changes nothing.
      expect(await problem(s().dismissReports(global, g))).toBe('illegal_state');
      // The detail test's "has reports" filter reads every group: these reports go.
      await owner`DELETE FROM reports WHERE id IN (${first}, ${second})`;
    });

    test('the detail: rules, counts by role and status, flagged messages counted, never a body; the list pages oldest first', async () => {
      const ownerId = await person();
      const [m1, m2] = [await person(), await person()];
      const g = await group(ownerId, { status: 'active', name: letters(`Detail ${run}`) });
      await join(g, m1, 'admin');
      await join(g, m2);
      await owner`UPDATE group_members SET status = 'left' WHERE group_id = ${g} AND user_id = ${m2}`;
      await owner`INSERT INTO group_rules (group_id, position, text) VALUES (${g}, 1, 'Be kind')`;
      await owner`
      INSERT INTO group_messages (group_id, sender_id, kind, body, safety_flags)
      VALUES (${g}, ${m1}, 'text', 'secret words', '{money}'), (${g}, ${m1}, 'text', 'fine', '{}')`;
      // Same name, another status: the list keeps to the status asked for.
      await group(ownerId, { status: 'paused', name: letters(`Detail ${run} paused`) });
      const detail = (await s().detail(global, g)) as Record<string, unknown>;
      const page = (await s().list(global, {
        status: 'active',
        q: letters(`Detail ${run}`),
      } as never)) as {
        items: { id: string }[];
      };
      const reports = (await s().list(global, {
        status: 'active',
        has_reports: true,
      } as never)) as {
        items: unknown[];
      };
      expect({
        rules: detail.rules,
        counts: detail.member_counts,
        flagged: detail.flagged_message_count,
        reports: detail.report_count,
        events: detail.event_count,
        body: JSON.stringify(detail).includes('secret words'),
        searched: page.items.map((i) => i.id),
        hasReports: reports.items.length,
      }).toEqual({
        rules: [{ position: 1, text: 'Be kind' }],
        counts: { by_role: { owner: 1, admin: 1, member: 0 }, by_status: { active: 2, left: 1 } },
        flagged: 1,
        reports: 0,
        events: 0,
        body: false,
        searched: [g],
        hasReports: 0,
      });
    });
  },
);
