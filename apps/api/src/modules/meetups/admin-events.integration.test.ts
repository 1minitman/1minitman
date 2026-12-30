import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { adminScopes, createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { postgresAdminEventsStore } from './index';

// A18 group events and venues (MOD-13-API-10a, P-0849; rules 25–27; TRX-026) on PostgreSQL
// through the admin app: the events list never shows a date and is scoped by the group's city; an
// admin cancel stores who and why, winds the event down and is audited with the members going
// (rule 26; the notice itself waits for its copy, GAP-MOD13-06); venues are always public places,
// scoped by their city, and each write is audited. Every row is this run's own and removed after.

const url = process.env.ADMIN_DATABASE_URL;

type Who = { adminId: string; cookie: string };
type Json = Record<string, unknown>;
const PERMISSIONS = ['groups.moderate', 'venues.manage'];

describe.skipIf(!url)('A18 group events and venues on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];
  const venues: string[] = [];
  const groups: string[] = [];
  let lagos = 0;
  let abuja = 0;
  let global: Who;
  let lagosOnly: Who;
  let ghana: Who;
  let n = 0;
  // P-1007: the lists' default page size, set by the test that reads it.
  let eventsPage = 20;

  const makeAdmin = async (label: string, scope: { kind: string; value?: string }) => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_aevents_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A18 group events and venues test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(PERMISSIONS.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `a18.${label}.${run}@1minit.com`,
          fullName: 'Synthetic A18',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx.insert(adminUserRoles).values({
        adminId: user!.id,
        roleId: role!.id,
        scopeKind: scope.kind as 'global',
        ...(scope.value ? { scopeValue: scope.value } : {}),
      });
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
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor!.id,
      idleMinutes: 30,
    });
    return {
      adminId,
      cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0]!,
    };
  };

  const member = async () => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, country, first_name) VALUES (${`a18.${run}.${n}@example.test`}, 'NG', 'Ada')
      RETURNING id::text AS id`);
    members.push(row!.id);
    return row!.id;
  };

  const venue = async (cityId: number | null) => {
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO venues (name, area, category, location, city_id)
      VALUES (${`A18 cafe ${run} ${venues.length}`}, 'Lekki', 'cafe',
              'SRID=4326;POINT(3.4219 6.4281)', ${cityId})
      RETURNING id::text AS id`);
    venues.push(row!.id);
    return row!.id;
  };

  /** A group in `cityId` with a scheduled event next week and `going` members going. */
  const groupEvent = async (cityId: number, going = 2) => {
    const owner = await member();
    const [g] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO groups (owner_id, name, status, guidelines_accepted_at, city_id)
      VALUES (${owner}::uuid, ${`Walkers ${letters} ${groups.length}`}, 'active', now(), ${cityId})
      RETURNING id::text AS id`);
    groups.push(g!.id);
    const place = await venue(cityId);
    const [m] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO meetups (kind, title, created_by, group_id, venue_id, starts_at, ends_at,
                           capacity, status)
      VALUES ('group', 'Walk', ${owner}::uuid, ${g!.id}::uuid, ${place}::uuid,
              now() + interval '7 days', now() + interval '7 days 2 hours', 10, 'scheduled')
      RETURNING id::text AS id`);
    for (let i = 0; i < going; i += 1) {
      const who = await member();
      await database.db.execute(sql`
        INSERT INTO meetup_rsvps (meetup_id, user_id, status)
        VALUES (${m!.id}::uuid, ${who}::uuid, 'going')`);
    }
    return { groupId: g!.id, meetupId: m!.id, owner };
  };

  /** A date between two members (rule 25: never on A18). */
  const date = async () => {
    const [a, b] = [await member(), await member()].sort();
    const [chat] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${a!}::uuid, ${b!}::uuid, 'open') RETURNING id::text AS id`);
    const place = await venue(lagos);
    const [m] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at,
                           status)
      VALUES ('date', 'Coffee', ${a!}::uuid, ${chat!.id}::uuid, ${place}::uuid,
              now() + interval '2 days', now() + interval '2 days 2 hours', 'accepted')
      RETURNING id::text AS id`);
    return m!.id;
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 6 });
    access = createAdminAccess({ appEnv: 'local', database });
    const [l] = await database.db.execute<{ id: number }>(
      sql`SELECT id FROM cities WHERE country = 'NG' AND ascii_name = 'lagos'`,
    );
    const [a] = await database.db.execute<{ id: number }>(
      sql`SELECT id FROM cities WHERE country = 'NG' AND ascii_name = 'abuja'`,
    );
    lagos = Number(l!.id);
    abuja = Number(a!.id);
    global = await makeAdmin('global', { kind: 'global' });
    lagosOnly = await makeAdmin('lagos', { kind: 'city', value: String(lagos) });
    ghana = await makeAdmin('gh', { kind: 'country', value: 'GH' });
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        adminEvents: {
          events: postgresAdminEventsStore(database, () => eventsPage),
          scopesOf: (adminId: string, permission: string) =>
            adminScopes(database, adminId, permission),
        },
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const ids = sql`${`{${members.join(',')}}`}::uuid[]`;
          await tx.execute(sql`DELETE FROM meetups WHERE created_by = ANY(${ids})`);
          await tx.execute(
            sql`DELETE FROM conversations WHERE user_a = ANY(${ids}) OR user_b = ANY(${ids})`,
          );
          await tx.execute(
            sql`DELETE FROM groups WHERE id = ANY(${`{${groups.join(',')}}`}::uuid[])`,
          );
          await tx.execute(
            sql`DELETE FROM venues WHERE id = ANY(${`{${venues.join(',')}}`}::uuid[])`,
          );
          await tx.execute(sql`DELETE FROM users WHERE id = ANY(${ids})`);
          await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
          await tx
            .delete(adminRolePermissions)
            .where(inArray(adminRolePermissions.roleId, roleIds));
          await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
          await tx
            .update(adminSessions)
            .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
            .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
        }),
      url,
    );
    await database.close();
  });

  const call = (who: Who, method: string, path: string, body?: unknown, ifMatch?: string | null) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(ifMatch ? { 'if-match': ifMatch } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const reason = 'the venue closed for renovation this week';
  const auditOf = async (targetId: string) =>
    (
      await database.db.execute<{ action: string; after: Json | null }>(sql`
        SELECT action, after FROM admin_audit_log WHERE target_id = ${targetId} ORDER BY id`)
    ).map((row) => ({ action: row.action, after: row.after }));
  /** Every event id the admin's list gives, all pages. */
  const listedIds = async (who: Who, when = 'upcoming') => {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await call(
        who,
        'GET',
        `/events?when=${when}&limit=50${cursor ? `&cursor=${cursor}` : ''}`,
      );
      expect(res.status).toBe(200);
      const body = await json(res);
      ids.push(...(body.items as Json[]).map((item) => String(item.id)));
      cursor = body.next_cursor as string | null;
    } while (cursor);
    return ids;
  };

  test('rule 25: the events list gives group meet-ups only, never a date, within the admin’s scopes', async () => {
    const inLagos = await groupEvent(lagos);
    const inAbuja = await groupEvent(abuja);
    const aDate = await date();
    const all = await listedIds(global);
    expect(all).toContain(inLagos.meetupId);
    expect(all).toContain(inAbuja.meetupId);
    expect(all).not.toContain(aDate);
    const lagosIds = await listedIds(lagosOnly);
    expect(lagosIds).toContain(inLagos.meetupId);
    expect(lagosIds).not.toContain(inAbuja.meetupId);
    expect(await listedIds(ghana)).not.toContain(inLagos.meetupId);
    // A date cannot be reached by its id either.
    const res = await call(global, 'POST', `/events/${aDate}/cancel`, {
      reason_code: 'other',
      reason,
    });
    expect(res.status).toBe(404);
  });

  test('rule 26: an admin cancel stores the admin, the reason code and the note, winds the event down (a pending proposal declined, a live share revoked, a scheduled check-in cancelled) and is audited with the members going; outside the scopes 404, once cancelled 409', async () => {
    const event = await groupEvent(lagos, 3);
    await database.db.execute(sql`
      INSERT INTO meetup_time_proposals (meetup_id, proposed_by, starts_at, status)
      VALUES (${event.meetupId}::uuid, ${event.owner}::uuid, now() + interval '8 days', 'pending')`);
    // A live share to the owner's active trusted contact, and the owner's scheduled check-in.
    const [contact] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opted_in_at)
      VALUES (${event.owner}::uuid, 'Kemi', '+2348000000001', 'sms', 'active', now())
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO meetup_shares (meetup_id, user_id, trusted_contact_id, token_hash, expires_at)
      VALUES (${event.meetupId}::uuid, ${event.owner}::uuid, ${contact!.id}::uuid,
              ${Buffer.alloc(32, n)}, now() + interval '8 days')`);
    await database.db.execute(sql`
      INSERT INTO safety_checkins (meetup_id, user_id, status, due_at, respond_by)
      VALUES (${event.meetupId}::uuid, ${event.owner}::uuid, 'scheduled',
              now() + interval '7 days 2 hours', now() + interval '7 days 2 hours 15 minutes')`);
    expect(
      (
        await call(ghana, 'POST', `/events/${event.meetupId}/cancel`, {
          reason_code: 'venue_unavailable',
          reason,
        })
      ).status,
    ).toBe(404);
    const res = await call(lagosOnly, 'POST', `/events/${event.meetupId}/cancel`, {
      reason_code: 'venue_unavailable',
      note: 'The venue is closed this week.',
      reason,
    });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({
      id: event.meetupId,
      status: 'cancelled',
      cancel_reason_code: 'venue_unavailable',
      going_count: 3,
    });
    const [stored] = await database.db.execute<Json>(sql`
      SELECT cancelled_by_kind::text AS kind, cancelled_by_admin::text AS admin, cancel_note,
             cancelled_at IS NOT NULL AS at
        FROM meetups WHERE id = ${event.meetupId}::uuid`);
    expect(stored).toEqual({
      kind: 'admin',
      admin: lagosOnly.adminId,
      cancel_note: 'The venue is closed this week.',
      at: true,
    });
    const [proposal] = await database.db.execute<{ status: string }>(sql`
      SELECT status FROM meetup_time_proposals WHERE meetup_id = ${event.meetupId}::uuid`);
    expect(proposal!.status).toBe('declined');
    const [wound] = await database.db.execute<{ revoked: boolean; checkin: string }>(sql`
      SELECT (SELECT revoked_at IS NOT NULL FROM meetup_shares WHERE meetup_id = ${event.meetupId}::uuid) AS revoked,
             (SELECT status::text FROM safety_checkins WHERE meetup_id = ${event.meetupId}::uuid) AS checkin`);
    expect(wound).toEqual({ revoked: true, checkin: 'cancelled' });
    const audit = await auditOf(event.meetupId);
    expect(audit.map((row) => row.action)).toEqual(['event.cancel']);
    expect(audit[0]!.after).toMatchObject({ status: 'cancelled', members_going: 3 });
    const again = await call(global, 'POST', `/events/${event.meetupId}/cancel`, {
      reason_code: 'other',
      reason,
    });
    expect(again.status).toBe(409);
    // The reason is required (the permission requires one).
    const fresh = await groupEvent(lagos);
    expect(
      (await call(global, 'POST', `/events/${fresh.meetupId}/cancel`, { reason_code: 'other' }))
        .status,
    ).toBe(422);
  });

  // P-1288 (TRX-1062; GAP-MOD12-42): the staff cancel path unpins the group card in its own
  // transaction; another event's pinned card is untouched.
  test('rule 26: an admin cancel unpins the event’s group card; another event’s card stays pinned (P-1288)', async () => {
    const event = await groupEvent(lagos);
    const other = await groupEvent(lagos);
    const card = async (groupId: string, meetupId: string) => {
      const [row] = await database.db.execute<{ id: string }>(sql`
        INSERT INTO group_messages (group_id, kind, meetup_id, is_pinned)
        VALUES (${groupId}::uuid, 'system', ${meetupId}::uuid, true) RETURNING id::text AS id`);
      return row!.id;
    };
    const mine = await card(event.groupId, event.meetupId);
    const theirs = await card(other.groupId, other.meetupId);
    const res = await call(global, 'POST', `/events/${event.meetupId}/cancel`, {
      reason_code: 'venue_unavailable',
      reason,
    });
    expect(res.status).toBe(200);
    const rows = await database.db.execute<{ id: string; is_pinned: boolean }>(sql`
      SELECT id::text AS id, is_pinned FROM group_messages
       WHERE id = ANY(${`{${mine},${theirs}}`}::uuid[])`);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.is_pinned]))).toEqual({
      [mine]: false,
      [theirs]: true,
    });
  });

  test('rule 26: an event that has ended cannot be cancelled: 409, the row untouched, nothing audited', async () => {
    const event = await groupEvent(lagos);
    // Ended an hour ago, but nothing has marked it completed yet.
    await database.db.execute(sql`
      UPDATE meetups SET starts_at = now() - interval '3 hours', ends_at = now() - interval '1 hour'
       WHERE id = ${event.meetupId}::uuid`);
    const before = await database.db.execute<Json>(sql`
      SELECT status::text AS status, cancelled_at, cancelled_by_admin::text AS admin,
             cancel_reason_code FROM meetups WHERE id = ${event.meetupId}::uuid`);
    const res = await call(global, 'POST', `/events/${event.meetupId}/cancel`, {
      reason_code: 'other',
      reason,
    });
    expect(res.status).toBe(409);
    expect(await json(res)).toMatchObject({ reason: 'illegal_state' });
    const after = await database.db.execute<Json>(sql`
      SELECT status::text AS status, cancelled_at, cancelled_by_admin::text AS admin,
             cancel_reason_code FROM meetups WHERE id = ${event.meetupId}::uuid`);
    expect([...after]).toEqual([...before]);
    expect(before[0]).toMatchObject({ status: 'scheduled', admin: null });
    expect(await auditOf(event.meetupId)).toEqual([]);
  });

  test('rule 27: a venue is always a public place: no is_public_place field is accepted, and the table’s CHECK refuses false', async () => {
    const refused = await call(global, 'POST', '/venues', {
      name: `Private ${run}`,
      category: 'cafe',
      location: { latitude: 6.4281, longitude: 3.4219 },
      city_id: lagos,
      is_public_place: false,
      reason,
    });
    expect(refused.status).toBe(422);
    const made = await call(global, 'POST', '/venues', {
      name: `Public ${run}`,
      category: 'park',
      location: { latitude: 6.4281, longitude: 3.4219 },
      city_id: lagos,
      reason,
    });
    expect(made.status).toBe(201);
    const id = String((await json(made)).id);
    venues.push(id);
    const patched = await call(
      global,
      'PATCH',
      `/venues/${id}`,
      { is_public_place: false, reason },
      made.headers.get('etag'),
    );
    expect(patched.status).toBe(422);
    const checked = await database.db
      .execute(sql`UPDATE venues SET is_public_place = false WHERE id = ${id}::uuid`)
      .then(
        () => 'updated',
        (error: { cause?: { code?: string } }) => error.cause?.code,
      );
    expect(checked).toBe('23514');
  });

  test('venues: list and read within the admin’s scopes; add, edit and deactivate audited; a city outside the scopes is refused', async () => {
    const outside = await venue(abuja);
    const made = await call(lagosOnly, 'POST', '/venues', {
      name: `Lagos spot ${run}`,
      category: 'cafe',
      location: { latitude: 6.43, longitude: 3.42 },
      city_id: lagos,
      busy_hours_note: 'Busy after 6 pm',
      reason,
    });
    expect(made.status).toBe(201);
    const id = String((await json(made)).id);
    venues.push(id);
    const read = await call(lagosOnly, 'GET', `/venues/${id}`);
    expect(read.status).toBe(200);
    // The ETag is the venue's `updated_at` (UTC, microseconds): no version column (P-0849).
    expect(read.headers.get('etag')).toBe(`"${String((await json(read)).updated_at)}"`);
    expect((await call(lagosOnly, 'GET', `/venues/${outside}`)).status).toBe(404);
    const list = await json(await call(lagosOnly, 'GET', `/venues?q=${run}&limit=100`));
    const listed = (list.items as Json[]).map((item) => item.id);
    expect(listed).toContain(id);
    expect(listed).not.toContain(outside);
    // Placing a venue in a city outside the scopes is refused.
    expect(
      (
        await call(lagosOnly, 'POST', '/venues', {
          name: `Abuja spot ${run}`,
          category: 'cafe',
          location: { latitude: 9.07, longitude: 7.49 },
          city_id: abuja,
          reason,
        })
      ).status,
    ).toBe(422);
    const edited = await call(
      lagosOnly,
      'PATCH',
      `/venues/${id}`,
      { name: `Lagos spot renamed ${run}`, reason },
      read.headers.get('etag'),
    );
    expect(edited.status).toBe(200);
    expect(await json(edited)).toMatchObject({
      name: `Lagos spot renamed ${run}`,
      is_active: true,
    });
    const off = await call(
      lagosOnly,
      'PATCH',
      `/venues/${id}`,
      { is_active: false, reason },
      edited.headers.get('etag'),
    );
    expect(await json(off)).toMatchObject({ is_active: false });
    expect((await auditOf(id)).map((row) => row.action)).toEqual([
      'venue.create',
      'venue.update',
      'venue.deactivate',
    ]);
  });

  test('venue edits name the version read: 428 without If-Match, 412 on a stale tag, and neither changes the venue or writes an audit row', async () => {
    const made = await call(global, 'POST', '/venues', {
      name: `Versioned ${run}`,
      category: 'culture',
      location: { latitude: 6.44, longitude: 3.41 },
      city_id: lagos,
      reason,
    });
    expect(made.status).toBe(201);
    const id = String((await json(made)).id);
    venues.push(id);
    const first = made.headers.get('etag');
    expect(first).toMatch(/^"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z"$/);
    const missing = await call(global, 'PATCH', `/venues/${id}`, { name: `No tag ${run}`, reason });
    expect(missing.status).toBe(428);
    const edited = await call(
      global,
      'PATCH',
      `/venues/${id}`,
      { name: `Versioned once ${run}`, reason },
      first,
    );
    expect(edited.status).toBe(200);
    const second = edited.headers.get('etag');
    expect(second).not.toBe(first);
    const stale = await call(
      global,
      'PATCH',
      `/venues/${id}`,
      { name: `Stale ${run}`, reason },
      first,
    );
    expect(stale.status).toBe(412);
    const weak = await call(
      global,
      'PATCH',
      `/venues/${id}`,
      { name: `Weak ${run}`, reason },
      `W/${second}`,
    );
    expect(weak.status).toBe(412);
    const now = await json(await call(global, 'GET', `/venues/${id}`));
    expect(now.name).toBe(`Versioned once ${run}`);
    expect((await auditOf(id)).map((row) => row.action)).toEqual(['venue.create', 'venue.update']);
  });

  test('with no limit the events and venues pages are meetup.admin_page_size, read per request (P-1007)', async () => {
    await groupEvent(lagos, 1);
    await groupEvent(lagos, 2);
    try {
      eventsPage = 1;
      const events = await json(await call(global, 'GET', '/events?when=upcoming'));
      const venuesPage = await json(await call(global, 'GET', '/venues'));
      expect([(events.items as Json[]).length, events.next_cursor !== null]).toEqual([1, true]);
      expect((venuesPage.items as Json[]).length).toBe(1);
      eventsPage = 2;
      expect(
        ((await json(await call(global, 'GET', '/events?when=upcoming'))).items as Json[]).length,
      ).toBe(2);
    } finally {
      eventsPage = 20;
    }
  });

  test('the lists: recent events, venue filters and pages; a cursor of another list and a duplicate place id are 422', async () => {
    const past = await groupEvent(lagos, 1);
    await database.db.execute(sql`
      UPDATE meetups SET starts_at = now() - interval '3 hours', ends_at = now() - interval '1 hour'
       WHERE id = ${past.meetupId}::uuid`);
    expect(await listedIds(global, 'recent')).toContain(past.meetupId);
    expect(await listedIds(global, 'upcoming')).not.toContain(past.meetupId);
    const upcoming = await json(await call(global, 'GET', '/events?when=upcoming&limit=1'));
    if (upcoming.next_cursor) {
      const wrong = await call(global, 'GET', `/events?when=recent&cursor=${upcoming.next_cursor}`);
      expect(wrong.status).toBe(422);
    }
    const placeId = `place-${run}`;
    const first = await call(global, 'POST', '/venues', {
      name: `Filtered ${run}`,
      category: 'gallery',
      location: { latitude: 6.45, longitude: 3.4 },
      city_id: lagos,
      google_place_id: placeId,
      reason,
    });
    expect(first.status).toBe(201);
    venues.push(String((await json(first)).id));
    const dup = await call(global, 'POST', '/venues', {
      name: `Filtered again ${run}`,
      category: 'gallery',
      location: { latitude: 6.45, longitude: 3.4 },
      city_id: lagos,
      google_place_id: placeId,
      reason,
    });
    expect(dup.status).toBe(422);
    const filtered = await json(
      await call(
        global,
        'GET',
        `/venues?q=Filtered%20${run}&category=gallery&city_id=${lagos}&active=true&limit=1`,
      ),
    );
    expect((filtered.items as Json[]).map((item) => item.name)).toEqual([`Filtered ${run}`]);
    const pageOne = await json(await call(global, 'GET', `/venues?q=${run}&limit=1`));
    expect(pageOne.next_cursor).not.toBeNull();
    const pageTwo = await call(
      global,
      'GET',
      `/venues?q=${run}&limit=1&cursor=${pageOne.next_cursor}`,
    );
    expect(pageTwo.status).toBe(200);
    expect((await call(global, 'GET', '/venues?cursor=not-a-cursor')).status).toBe(422);
  });
});
