import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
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
import {
  createEscalations,
  escalationEvents,
  escalationReassigner,
  postgresEscalationsStore,
  type Escalations,
} from './index';
import {
  endPlacementForTest,
  placeMemberForTest,
} from '../member-identity/member-location.test-support';

// A15, the safety desk (MOD-13-API-09, P-0587; rules 23, 28; TRX-026; coordinator, 15 Dec 2026)
// on PostgreSQL through the admin app: the queue's order, page and scope (country, city, the
// `safety_desk` queue; 404 outside), the detail's cards (last four digits only), and each write
// with its exact audit set, its timeline row and its `escalation.updated` event.

const url = process.env.ADMIN_DATABASE_URL;

/**
 * A member's number for this run (`uq_phone_one_account`: a fixed number fails a second run on the
 * same database): five random digits per run, then the four the test reads back.
 */
const PHONE_RUN = String(Math.floor(Math.random() * 100_000)).padStart(5, '0');
const phone = (last4: string) => `+23480${PHONE_RUN}${last4}`;
/** The alerted check-in's coarse point: distinctive digits the leak checks look for (P-0685). */
const CHECKIN_COORDINATES = ['3.4219371', '6.4281953'] as const;
const CHECKIN_POINT = `SRID=4326;POINT(${CHECKIN_COORDINATES[0]} ${CHECKIN_COORDINATES[1]})`;

/**
 * The leak check's text (P-0685, after P-0597): the whole answer, with ids and timestamps cut out
 * of every string value (a space, so the halves cannot join into new digits) and generated
 * references blanked by key. Four random digits turn up in a UUIDv7 or a timestamp by chance; a
 * member's number or a contact's name cannot.
 */
const UUID_IN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TIME_IN = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})?/g;
const GENERATED_KEYS = new Set(['public_ref', 'next_cursor']);
const withoutGenerated = (value: unknown, key = ''): unknown => {
  if (typeof value === 'string')
    return GENERATED_KEYS.has(key) ? '' : value.replace(UUID_IN, ' ').replace(ISO_TIME_IN, ' ');
  if (Array.isArray(value)) return value.map((inner) => withoutGenerated(inner, key));
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([name, inner]) => [
        name,
        withoutGenerated(inner, name),
      ]),
    );
  return value;
};
const leakText = (body: unknown) => JSON.stringify(withoutGenerated(body));

type Who = { adminId: string; cookie: string };
type Json = Record<string, unknown>;

describe.skipIf(!url)('A15 safety desk on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let desk: Escalations;
  // P-1007: the queue page size, set by the test that reads it.
  let escalationsPage = 50;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  /** Active admins holding safety.escalations: each gets the desk's notice. */
  const deskHolders: string[] = [];
  const members: string[] = [];
  const venues: string[] = [];
  const published: { type: string; data: Json; scope: unknown }[] = [];
  let lagos = 0;
  let abuja = 0;
  let global: Who;
  let nigeria: Who;
  let ghana: Who;
  let lagosOnly: Who;
  let queueDesk: Who;
  let otherQueue: Who;
  let noDesk: Who;
  /** P-1042 (TRX-818): the desk in Nigeria without `users.pii.read`. */
  let ngNoPii: Who;
  /** P-1042: the desk in Nigeria with `users.pii.read` for Ghana only. */
  let ngPiiGhana: Who;
  let suspended = '';
  let n = 0;

  const makeAdmin = async (
    label: string,
    scope: { kind: string; value?: string },
    permission: string | readonly string[] = 'safety.escalations',
    status: 'active' | 'suspended' = 'active',
    /** A second role at its own scope (P-1042: `users.pii.read` scoped apart from the desk). */
    also?: { permission: string; scope: { kind: string; value?: string } },
  ): Promise<Who> => {
    const permissions = typeof permission === 'string' ? [permission] : [...permission];
    const adminId = await withAdminTx(database, async (tx) => {
      const role = async (suffix: string, keys: readonly string[]) => {
        const [made] = await tx
          .insert(adminRoles)
          .values({
            key: `t_desk_${label}${suffix}_${letters}`,
            name: `Test ${label}${suffix}`,
            description: 'A15 safety desk test role',
          })
          .returning({ id: adminRoles.id });
        roleIds.push(made!.id);
        await tx
          .insert(adminRolePermissions)
          .values(keys.map((key) => ({ roleId: made!.id, permissionKey: key })));
        return made!;
      };
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `desk.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Desk',
          displayName: label,
          status,
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const grants = [{ suffix: '', keys: permissions, scope }];
      if (also) grants.push({ suffix: '_b', keys: [also.permission], scope: also.scope });
      for (const grant of grants) {
        const made = await role(grant.suffix, grant.keys);
        await tx.insert(adminUserRoles).values({
          adminId: user!.id,
          roleId: made.id,
          scopeKind: grant.scope.kind as 'global',
          ...(grant.scope.value ? { scopeValue: grant.scope.value } : {}),
        });
      }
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
    if (permissions.includes('safety.escalations') && status === 'active') {
      deskHolders.push(adminId);
    }
    if (status !== 'active') return { adminId, cookie: '' };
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

  /** A member in `country`, in `cityId` (a Lagos or Abuja row) or none. */
  const member = async (country = 'NG', cityId: number | null = null, phone?: string) => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name) VALUES (${`desk.${run}.${n}@example.test`}, 'Ada')
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, city_id)
      VALUES (${row!.id}::uuid, ${`Desk${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term',
              ${cityId})`);
    if (phone) {
      await database.db.execute(sql`
        INSERT INTO phone_numbers (user_id, e164, country, number_type, verified_at)
        VALUES (${row!.id}::uuid, ${phone}, ${country}, 'mobile', now())`);
    }
    // P-0952: the country is set by the location write, as a real member's is.
    await placeMemberForTest(row!.id, country, cityId);
    members.push(row!.id);
    return row!.id;
  };

  /** An escalation, `minutesAgo` old. */
  const escalation = async (
    userId: string,
    kind: string,
    minutesAgo: number,
    extra: { meetupId?: string; checkinId?: string; status?: string } = {},
  ) => {
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO safety_escalations (user_id, kind, status, meetup_id, checkin_id, created_at)
      VALUES (${userId}::uuid, ${kind}::escalation_kind_t, ${extra.status ?? 'open'},
              ${extra.meetupId ?? null}::uuid, ${extra.checkinId ?? null}::uuid,
              now() - make_interval(mins => ${minutesAgo}))
      RETURNING id::text AS id`);
    return row!.id;
  };

  /** A date at a venue with the member's alerted check-in (a coarse point) and the other member. */
  const missedDate = async (userId: string) => {
    const other = await member('NG');
    await database.db.execute(sql`UPDATE users SET first_name = 'Bola', is_verified = true,
                                    verified_at = now() WHERE id = ${other}::uuid`);
    const [low, high] = [userId, other].sort();
    const [chat] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${low!}::uuid, ${high!}::uuid, 'open') RETURNING id::text AS id`);
    const [venue] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO venues (name, area, category, location)
      VALUES (${`Desk cafe ${run}`}, 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
      RETURNING id::text AS id`);
    venues.push(venue!.id);
    const [m] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at,
                           status, share_with_trusted)
      VALUES ('date', 'Coffee', ${other}::uuid, ${chat!.id}::uuid, ${venue!.id}::uuid,
              now() - interval '3 hours', now() - interval '1 hour', 'accepted', false)
      RETURNING id::text AS id`);
    const [c] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO safety_checkins (meetup_id, user_id, status, due_at, respond_by, snooze_count,
                                   alert_sent_at, last_coarse_location)
      VALUES (${m!.id}::uuid, ${userId}::uuid, 'alerted', now() - interval '1 hour',
              now() - interval '45 minutes', 1, now(), ${CHECKIN_POINT})
      ON CONFLICT (meetup_id, user_id) DO UPDATE
        SET status = 'alerted', snooze_count = 1, alert_sent_at = now(),
            last_coarse_location = EXCLUDED.last_coarse_location
      RETURNING id::text AS id`);
    return { meetupId: m!.id, checkinId: c!.id, other };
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
    // P-1042 (TRX-818): a number reveal needs `users.pii.read` (with its step-up) as well.
    const deskAndPii = ['safety.escalations', 'users.pii.read'];
    nigeria = await makeAdmin('ng', { kind: 'country', value: 'NG' }, deskAndPii);
    ghana = await makeAdmin('gh', { kind: 'country', value: 'GH' }, deskAndPii);
    ngNoPii = await makeAdmin('ngnopii', { kind: 'country', value: 'NG' });
    ngPiiGhana = await makeAdmin('ngpiigh', { kind: 'country', value: 'NG' }, undefined, 'active', {
      permission: 'users.pii.read',
      scope: { kind: 'country', value: 'GH' },
    });
    lagosOnly = await makeAdmin('lagos', { kind: 'city', value: String(lagos) });
    queueDesk = await makeAdmin('queue', { kind: 'queue', value: 'safety_desk' });
    otherQueue = await makeAdmin('otherq', { kind: 'queue', value: 'face_mismatch_review' });
    noDesk = await makeAdmin('nodesk', { kind: 'global' }, 'jobs.read');
    suspended = (await makeAdmin('susp', { kind: 'global' }, 'safety.escalations', 'suspended'))
      .adminId;
    const base = testAppDeps();
    const hub = {
      publishToAll: (event: { type: string; data: Json; scope: unknown }) => {
        published.push({ type: event.type, data: event.data, scope: event.scope });
        return Promise.resolve(1);
      },
    } as never;
    desk = createEscalations({
      store: postgresEscalationsStore(database, () => escalationsPage),
      events: escalationEvents(hub),
      logger: base.logger,
    });
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        safetyDesk: {
          escalations: desk,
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
          // `safety_escalation_updates` is append-only (its trigger refuses even the cascade of a
          // deleted escalation), so escalations with a timeline, and their members, stay.
          const ids = sql`${`{${members.join(',')}}`}::uuid[]`;
          await tx.execute(sql`
            DELETE FROM safety_escalations e WHERE e.user_id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM safety_escalation_updates u WHERE u.escalation_id = e.id)`);
          await tx.execute(sql`
            DELETE FROM users u WHERE u.id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM safety_escalations e WHERE e.user_id = u.id)`);
          await tx.execute(
            sql`DELETE FROM admin_notifications WHERE admin_id = ANY(${`{${admins.join(',')}}`}::uuid[])`,
          );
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
    // P-0952: last, once the file's members are gone.
    await endPlacementForTest();
  });

  const call = (who: Who, method: string, path: string, body?: unknown) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const reason = 'called the member back on the desk line';
  const auditOf = async (targetId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${targetId} ORDER BY id`)
    ).map((row) => row.action);
  const timelineOf = async (id: string) =>
    (
      await database.db.execute<{ kind: string }>(sql`
        SELECT kind FROM safety_escalation_updates WHERE escalation_id = ${id}::uuid
         ORDER BY created_at, id`)
    ).map((row) => row.kind);
  /** The ids of the queue, all pages, filtered to this run's members. */
  const queueIds = async (who: Who, query = '', limit = 2) => {
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page += 1) {
      const res = await call(
        who,
        'GET',
        `/escalations?limit=${limit}${query}${cursor ? `&cursor=${cursor}` : ''}`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items: { id: string; user_id: string }[];
        next_cursor: string | null;
      };
      ids.push(...body.items.filter((i) => members.includes(i.user_id)).map((i) => i.id));
      cursor = body.next_cursor;
      if (!cursor) break;
    }
    return ids;
  };

  test('with no limit the queue page is meetup.escalations_page_size, read per request (P-1007)', async () => {
    const a = await member('NG', lagos);
    await escalation(a, 'missed_checkin', 20);
    await escalation(a, 'need_help', 10);
    const page = async () =>
      (await (await call(global, 'GET', '/escalations')).json()) as {
        items: unknown[];
        next_cursor: string | null;
      };
    try {
      escalationsPage = 1;
      const one = await page();
      expect([one.items.length, one.next_cursor !== null]).toEqual([1, true]);
      escalationsPage = 2;
      expect((await page()).items).toHaveLength(2);
    } finally {
      escalationsPage = 50;
    }
  });

  test('the queue: open work first, need_help and emergency_call first, then the oldest; paged by keyset', async () => {
    const a = await member('NG', lagos);
    const oldMissed = await escalation(a, 'missed_checkin', 50);
    const newHelp = await escalation(a, 'need_help', 5);
    const oldCall = await escalation(a, 'emergency_call', 30);
    const newMissed = await escalation(a, 'missed_checkin', 10);
    const resolved = await escalation(a, 'need_help', 60, { status: 'resolved' });
    expect(await queueIds(global, `&country=NG`)).toEqual(
      expect.arrayContaining([oldCall, newHelp, oldMissed, newMissed, resolved]),
    );
    const mine = (await queueIds(global)).filter((id) =>
      [oldMissed, newHelp, oldCall, newMissed, resolved].includes(id),
    );
    expect(mine).toEqual([oldCall, newHelp, oldMissed, newMissed, resolved]);
    // Filters.
    expect(
      (await queueIds(global, '&kind=need_help')).filter((id) => [newHelp, resolved].includes(id)),
    ).toEqual([newHelp, resolved]);
    expect(
      (await queueIds(global, '&status=resolved')).filter((id) => [newHelp, resolved].includes(id)),
    ).toEqual([resolved]);
    // A foreign cursor is refused.
    expect((await call(global, 'GET', '/escalations?cursor=bm9wZQ')).status).toBe(422);
  });

  test('scope: country, city and the safety_desk queue; outside every scope is 404, never 403', async () => {
    const inLagos = await escalation(await member('NG', lagos), 'need_help', 3);
    const inAbuja = await escalation(await member('NG', abuja), 'need_help', 3);
    const inGhana = await escalation(await member('GH'), 'need_help', 3);
    const pick = (ids: string[]) => ids.filter((id) => [inLagos, inAbuja, inGhana].includes(id));
    expect(pick(await queueIds(global, '', 100))).toEqual([inLagos, inAbuja, inGhana]);
    expect(pick(await queueIds(queueDesk, '', 100))).toEqual([inLagos, inAbuja, inGhana]);
    expect(pick(await queueIds(nigeria, '', 100))).toEqual([inLagos, inAbuja]);
    expect(pick(await queueIds(lagosOnly, '', 100))).toEqual([inLagos]);
    expect(pick(await queueIds(ghana, '', 100))).toEqual([inGhana]);
    // A queue grant of another queue covers no escalation.
    expect(pick(await queueIds(otherQueue, '', 100))).toEqual([]);
    expect((await call(otherQueue, 'GET', `/escalations/${inLagos}`)).status).toBe(404);
    expect((await call(lagosOnly, 'GET', `/escalations/${inAbuja}`)).status).toBe(404);
    expect((await call(ghana, 'GET', `/escalations/${inLagos}`)).status).toBe(404);
    expect(
      (await call(ghana, 'POST', `/escalations/${inLagos}/acknowledge`, { reason })).status,
    ).toBe(404);
    expect((await call(nigeria, 'GET', `/escalations/${inAbuja}`)).status).toBe(200);
    // Without the permission at all: 403 from the guard.
    expect((await call(noDesk, 'GET', '/escalations')).status).toBe(403);
    expect(await auditOf(inLagos)).toEqual([]);
  });

  test('the row and the detail: the queue columns without a name, number or place; the cards with the last four digits only; rule 21: the country’s emergency number', async () => {
    // Long, distinctive sensitive values (P-0685): a check for them proves something.
    const memberPhone = phone('0001');
    const contactName = `Kemi Adeyemi-Okafor ${run}`;
    const contactPhone = '+2348039990042';
    const a = await member('NG', lagos, memberPhone);
    const { meetupId, checkinId, other } = await missedDate(a);
    // Nigeria's emergency number is seeded (112, OD-09).
    const [contact] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO trusted_contacts (user_id, name, phone, channel, status, relationship, opt_in_sent_at, opted_in_at)
      VALUES (${a}::uuid, ${contactName}, ${contactPhone}, 'sms', 'active', 'sister', now(), now())
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO trusted_contact_messages (trusted_contact_id, meetup_id, direction, kind, channel, status)
      VALUES (${contact!.id}::uuid, ${meetupId}::uuid, 'outbound', 'missed_checkin', 'sms', 'failed')`);
    const id = await escalation(a, 'missed_checkin', 2, { meetupId, checkinId });
    await database.db.execute(sql`UPDATE safety_escalations SET contacts_notified_at = now()
                                    WHERE id = ${id}::uuid`);

    const page = (await json(await call(global, 'GET', '/escalations?limit=100'))) as {
      items: Json[];
    };
    const row = page.items.find((i) => i.id === id)!;
    expect(row).toMatchObject({
      kind: 'missed_checkin',
      status: 'open',
      member: { nickname: expect.stringMatching(/^Desk/), city: 'Lagos' },
      meetup: { venue_name: `Desk cafe ${run}`, area: 'Lekki' },
      checkin: { snooze_count: 1 },
      contacts: { active: 1 },
    });
    // No contact name, no number, no place in the queue row (coordinator, 15 Dec 2026): the whole
    // row, with generated ids and times cut out (P-0685). The venue's name carries this run's random
    // hex and is matched exactly above, so it is cut out too.
    const text = leakText(row).replaceAll(`Desk cafe ${run}`, ' ');
    for (const secret of [
      contactName,
      'Kemi',
      'sister',
      contactPhone,
      contactPhone.slice(1),
      '0042',
      memberPhone,
      memberPhone.slice(1),
      '0001',
      ...CHECKIN_COORDINATES,
      'latitude',
      'longitude',
    ]) {
      expect(text.includes(secret)).toBe(false);
    }
    // And by field: none of the detail's cards or a location is on the row.
    for (const field of [
      'trusted_contacts',
      'member_phone_last4',
      'phone',
      'phone_last4',
      'location',
      'location_available',
      'last_coarse_location',
      'emergency',
    ]) {
      expect(row).not.toHaveProperty(field);
    }
    expect(Object.keys(row.member as Json).sort()).toEqual(['city', 'nickname']);
    expect(Object.keys(row.contacts as Json).sort()).toEqual(['active', 'notified_at']);

    const detail = await json(await call(global, 'GET', `/escalations/${id}`));
    expect(detail).toMatchObject({
      id,
      timeline: [],
      other_member: { id: other, first_name: 'Bola', verified: true },
      trusted_contacts: [
        {
          id: contact!.id,
          name: contactName,
          relationship: 'sister',
          channel: 'sms',
          status: 'active',
          phone_last4: '0042',
          last_message: { kind: 'missed_checkin', direction: 'outbound', status: 'failed' },
        },
      ],
      member_phone_last4: '0001',
      location_available: true,
    });
    expect((detail.emergency as Json | null)?.number).toBeTruthy();
    const detailText = leakText(detail);
    for (const secret of [
      contactPhone,
      contactPhone.slice(1),
      memberPhone,
      memberPhone.slice(1),
      ...CHECKIN_COORDINATES,
      'latitude',
      'longitude',
    ]) {
      expect(detailText.includes(secret)).toBe(false);
    }

    // A help escalation without a check-in: no last four digits, no location (0142's rule).
    const help = await escalation(await member('NG', null, phone('0002')), 'need_help', 1);
    expect(await json(await call(global, 'GET', `/escalations/${help}`))).toMatchObject({
      meetup: null,
      checkin: null,
      other_member: null,
      member_phone_last4: null,
      location_available: false,
    });
  });

  test('rule 23: acknowledge: sets acknowledged_at, appends acknowledged and writes escalation.acknowledge', async () => {
    published.length = 0;
    const id = await escalation(await member('NG', lagos), 'need_help', 4);
    const res = await call(nigeria, 'POST', `/escalations/${id}/acknowledge`, {
      reason,
      note: 'Calling now',
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({ id, status: 'acknowledged' });
    expect(body.acknowledged_at).toBeTruthy();
    expect(await timelineOf(id)).toEqual(['acknowledged']);
    expect(await auditOf(id)).toEqual(['escalation.acknowledge']);
    expect(published).toEqual([
      {
        type: 'escalation.updated',
        data: body,
        scope: { rule: 'escalations', country: 'NG', city: String(lagos) },
      },
    ]);
    // Twice: 409, nothing written.
    expect((await call(nigeria, 'POST', `/escalations/${id}/acknowledge`, { reason })).status).toBe(
      409,
    );
    expect(await auditOf(id)).toEqual(['escalation.acknowledge']);
    // A reason is required.
    expect((await call(nigeria, 'POST', `/escalations/${id}/acknowledge`, {})).status).toBe(422);
  });

  test('rule 23: a timeline row is immutable: an update or a delete is refused (append-only trigger), for the admin login and the owner alike; the row is unchanged', async () => {
    const id = await escalation(await member('NG', lagos), 'need_help', 4);
    expect(
      (await call(nigeria, 'POST', `/escalations/${id}/acknowledge`, { reason, note: 'On it' }))
        .status,
    ).toBe(200);
    const refused = (statement: Promise<unknown>) =>
      statement.then(
        () => 'none',
        (error: { code?: string; cause?: { code?: string } }) =>
          error.cause?.code ?? error.code ?? 'thrown',
      );
    const owner = postgres(process.env.DATABASE_MIGRATION_URL ?? '', {
      max: 1,
      onnotice: () => {},
    });
    try {
      for (const attempt of [
        refused(
          database.db.execute(sql`
            UPDATE safety_escalation_updates SET note = 'rewritten' WHERE escalation_id = ${id}::uuid`),
        ),
        refused(
          database.db.execute(sql`
            DELETE FROM safety_escalation_updates WHERE escalation_id = ${id}::uuid`),
        ),
        refused(
          owner`UPDATE safety_escalation_updates SET note = 'rewritten' WHERE escalation_id = ${id}::uuid`,
        ),
        refused(owner`DELETE FROM safety_escalation_updates WHERE escalation_id = ${id}::uuid`),
      ]) {
        expect(await attempt).toBe('42501');
      }
    } finally {
      await owner.end();
    }
    expect(await timelineOf(id)).toEqual(['acknowledged']);
    const [row] = await database.db.execute<{ note: string | null }>(sql`
      SELECT note FROM safety_escalation_updates WHERE escalation_id = ${id}::uuid`);
    expect(row!.note).toBe('On it');
  });

  test('rule 23: a timeline step: a note writes escalation.note.add; a status step escalation.status.update', async () => {
    published.length = 0;
    const id = await escalation(await member('NG', lagos), 'missed_checkin', 4);
    const step = (body: Json) => call(global, 'PATCH', `/escalations/${id}`, { reason, ...body });
    expect((await step({ kind: 'note', note: 'No answer on first call' })).status).toBe(200);
    expect(
      await json(await step({ kind: 'contacted_member', contact_method: 'phone_call' })),
    ).toMatchObject({ status: 'contacted_member' });
    // Authorities need who and when (rule 23).
    expect((await step({ kind: 'contacted_authorities' })).status).toBe(422);
    expect(
      await json(
        await step({
          kind: 'contacted_authorities',
          authority_name: 'Lekki police division',
          contacted_at: new Date().toISOString(),
          authority_reference: 'LK-12',
        }),
      ),
    ).toMatchObject({ status: 'contacted_authorities' });
    // Resolve needs an outcome and a note.
    expect((await step({ kind: 'resolved', note: 'Safe' })).status).toBe(422);
    const done = await json(
      await step({ kind: 'resolved', outcome: 'member_safe', note: 'Safe at home' }),
    );
    expect(done).toMatchObject({ status: 'resolved', outcome: 'member_safe' });
    expect(done.resolved_at).toBeTruthy();
    // Closed: nothing more is written.
    expect((await step({ kind: 'note', note: 'late note' })).status).toBe(409);
    expect(await timelineOf(id)).toEqual([
      'note',
      'contacted_member',
      'contacted_authorities',
      'resolved',
    ]);
    expect(await auditOf(id)).toEqual([
      'escalation.note.add',
      'escalation.status.update',
      'escalation.status.update',
      'escalation.status.update',
    ]);
    expect(published.map((e) => [e.type, (e.data as Json).status])).toEqual([
      ['escalation.updated', 'open'],
      ['escalation.updated', 'contacted_member'],
      ['escalation.updated', 'contacted_authorities'],
      ['escalation.updated', 'resolved'],
    ]);
    // A false alarm closes with that outcome.
    const other = await escalation(await member('NG', lagos), 'need_help', 4);
    expect(
      await json(
        await call(global, 'PATCH', `/escalations/${other}`, {
          reason,
          kind: 'false_alarm',
          note: 'Pressed by mistake',
        }),
      ),
    ).toMatchObject({ status: 'false_alarm', outcome: 'false_alarm' });
    expect(await auditOf(other)).toEqual(['escalation.status.update']);
  });

  test('assign: writes escalation.assign; only an active holder of safety.escalations whose scope covers the escalation', async () => {
    const id = await escalation(await member('NG', lagos), 'need_help', 4);
    const assign = (adminId: string) =>
      call(global, 'POST', `/escalations/${id}/assign`, { reason, admin_id: adminId });
    const refusal = async (adminId: string) => {
      const res = await assign(adminId);
      const body = (await res.json()) as { errors?: { path: string; code: string }[] };
      return [res.status, body.errors?.map((e) => `${e.path}/${e.code}`)];
    };
    expect(await refusal(noDesk.adminId)).toEqual([422, ['admin_id/not_allowed']]);
    expect(await refusal(suspended)).toEqual([422, ['admin_id/not_allowed']]);
    // Out of scope (coordinator, 16 Dec 2026): a Ghana-only desk admin cannot take a Lagos case,
    // even holding another permission globally (the cover is safety.escalations' own scope).
    expect(await refusal(ghana.adminId)).toEqual([422, ['admin_id/not_allowed']]);
    const mixed = await makeAdmin('mixed', { kind: 'country', value: 'GH' });
    const other = await makeAdmin('mixedjobs', { kind: 'global' }, 'jobs.read');
    await database.db.execute(sql`
      INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
      SELECT ${mixed.adminId}::uuid, role_id, 'global' FROM admin_user_roles
       WHERE admin_id = ${other.adminId}::uuid`);
    expect(await refusal(mixed.adminId)).toEqual([422, ['admin_id/not_allowed']]);
    // A city, a country and the safety_desk queue that cover it can.
    for (const who of [lagosOnly, queueDesk]) expect((await assign(who.adminId)).status).toBe(200);
    const res = await assign(nigeria.adminId);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ id, assigned_admin_id: nigeria.adminId });
    expect(await auditOf(id)).toEqual([
      'escalation.assign',
      'escalation.assign',
      'escalation.assign',
    ]);
    expect(await timelineOf(id)).toEqual([]);
  });

  test('a new escalation reaches the desk once: a priority-1 notice per active holder and escalation.created', async () => {
    published.length = 0;
    const id = await escalation(await member('NG', lagos), 'need_help', 0);
    await desk.announceRaised(id);
    await desk.announceRaised(id);
    const notices = await database.db.execute<{
      admin_id: string;
      priority: number;
      title: string;
    }>(sql`
      SELECT admin_id::text AS admin_id, priority, title FROM admin_notifications
       WHERE dedupe_key = ${`safety.escalation_created:${id}`}`);
    const toMine = notices.filter((r) => admins.includes(r.admin_id));
    expect(toMine.map((r) => r.admin_id).sort()).toEqual([...deskHolders].sort());
    expect(new Set(toMine.map((r) => `${r.priority} ${r.title.split(' SE-')[0]}`))).toEqual(
      new Set(['1 Needs help']),
    );
    expect(published.map((e) => [e.type, (e.data as Json).id])).toEqual([
      ['escalation.created', id],
      ['escalation.created', id],
    ]);
    // No escalation: nothing.
    published.length = 0;
    await desk.announceRaised(crypto.randomUUID());
    expect(published).toEqual([]);
  });
  test('reveal (rule 24): the member’s number, a contact’s number or the coarse area, one audit row per kind naming the field, never its value', async () => {
    const a = await member('NG', lagos, phone('0003'));
    const { meetupId, checkinId } = await missedDate(a);
    const [contact] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opt_in_sent_at, opted_in_at)
      VALUES (${a}::uuid, 'Kemi', '+2348039990043', 'sms', 'active', now(), now())
      RETURNING id::text AS id`);
    // Not the number to reveal: a newer one the member has released (a member has one unreleased
    // number at most, `uq_phone_user_current`, so "the newest" has one candidate).
    await database.db.execute(sql`
      INSERT INTO phone_numbers (user_id, e164, country, number_type, verified_at, released_at)
      VALUES (${a}::uuid, ${phone('9999')}, 'NG', 'mobile', now() + interval '1 minute', now())`);
    const [removed] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opt_in_sent_at, opted_in_at, removed_at)
      VALUES (${a}::uuid, 'Old', '+2348039990045', 'sms', 'removed', now(), now(), now())
      RETURNING id::text AS id`);
    const stranger = await member('NG', lagos);
    const [theirs] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opt_in_sent_at, opted_in_at)
      VALUES (${stranger}::uuid, 'Tunde', '+2348039990044', 'sms', 'active', now(), now())
      RETURNING id::text AS id`);
    const id = await escalation(a, 'missed_checkin', 2, { meetupId, checkinId });
    const reveal = (body: Json, who = nigeria) =>
      call(who, 'POST', `/escalations/${id}/reveal`, { reason, ...body });

    expect(await json(await reveal({ kind: 'member_phone' }))).toEqual({
      kind: 'member_phone',
      phone: phone('0003'),
      coarse_area: null,
    });
    expect(
      await json(await reveal({ kind: 'contact_phone', trusted_contact_id: contact!.id })),
    ).toEqual({ kind: 'contact_phone', phone: '+2348039990043', coarse_area: null });
    expect(await json(await reveal({ kind: 'coarse_area' }))).toEqual({
      kind: 'coarse_area',
      phone: null,
      coarse_area: { latitude: 6.43, longitude: 3.42 },
    });
    // Refusals: another member's contact (404), no contact named (422), no reason (422), out of
    // scope (404); none is written.
    expect((await reveal({ kind: 'contact_phone', trusted_contact_id: theirs!.id })).status).toBe(
      404,
    );
    expect((await reveal({ kind: 'contact_phone', trusted_contact_id: removed!.id })).status).toBe(
      404,
    );
    expect((await reveal({ kind: 'contact_phone' })).status).toBe(422);
    expect(
      (await call(nigeria, 'POST', `/escalations/${id}/reveal`, { kind: 'member_phone' })).status,
    ).toBe(422);
    expect((await reveal({ kind: 'member_phone' }, ghana)).status).toBe(404);

    expect(await auditOf(id)).toEqual([
      'escalation.member_phone.reveal',
      'escalation.contact.reveal',
      'escalation.location.reveal',
    ]);
    const rows = await database.db.execute<{ after: string; reason: string | null }>(sql`
      SELECT after::text AS after, reason FROM admin_audit_log WHERE target_id = ${id} ORDER BY id`);
    expect(rows.map((r) => r.reason)).toEqual([reason, reason, reason]);
    const text = rows.map((r) => r.after).join(' ');
    for (const value of [
      phone('0003'),
      phone('0003').slice(1),
      '+2348039990043',
      '2348039990043',
      'latitude',
      'longitude',
      '6.4281',
    ]) {
      expect(text.includes(value)).toBe(false);
    }
    expect(text).toContain('member_phone');
    expect(await timelineOf(id)).toEqual(['reveal_phone', 'reveal_contact', 'reveal_location']);

    // An escalation naming the meet-up but no check-in (the member's help on that date): the
    // area comes from the member's check-in for the meet-up.
    const byMeetup = await escalation(a, 'need_help', 1, { meetupId });
    expect(
      await json(
        await call(nigeria, 'POST', `/escalations/${byMeetup}/reveal`, {
          reason,
          kind: 'coarse_area',
        }),
      ),
    ).toEqual({
      kind: 'coarse_area',
      phone: null,
      coarse_area: { latitude: 6.43, longitude: 3.42 },
    });
    // Once resolved: 409, nothing revealed.
    await call(global, 'PATCH', `/escalations/${id}`, {
      reason,
      kind: 'resolved',
      outcome: 'member_safe',
      note: 'Safe',
    });
    expect((await reveal({ kind: 'member_phone' })).status).toBe(409);
    // A member whose only number was never verified: no number to reveal.
    const unverified = await member('NG', lagos);
    await database.db.execute(sql`
      INSERT INTO phone_numbers (user_id, e164, country, number_type)
      VALUES (${unverified}::uuid, ${phone('0008')}, 'NG', 'mobile')`);
    const theirsToo = await escalation(unverified, 'need_help', 1);
    expect(
      await json(
        await call(nigeria, 'POST', `/escalations/${theirsToo}/reveal`, {
          reason,
          kind: 'member_phone',
        }),
      ),
    ).toEqual({ kind: 'member_phone', phone: null, coarse_area: null });
    // No coarse area: null, still audited.
    const help = await escalation(await member('NG', lagos), 'need_help', 1);
    expect(
      await json(
        await call(nigeria, 'POST', `/escalations/${help}/reveal`, { reason, kind: 'coarse_area' }),
      ),
    ).toEqual({ kind: 'coarse_area', phone: null, coarse_area: null });
  });

  test('P-1042 (TRX-818) M4: each detail open writes member.view for the member and the other member of a date; the queue and a 404 write none', async () => {
    const memberViews = async (userId: string) =>
      database.db.execute<{ action: string; permission_key: string | null; admin_id: string }>(sql`
        SELECT action, permission_key, admin_id::text AS admin_id FROM admin_audit_log
         WHERE target_id = ${userId} ORDER BY id`);
    const a = await member('NG', lagos);
    const { meetupId, checkinId, other } = await missedDate(a);
    const id = await escalation(a, 'missed_checkin', 2, { meetupId, checkinId });
    expect((await call(nigeria, 'GET', '/escalations?limit=100')).status).toBe(200);
    expect((await call(ghana, 'GET', `/escalations/${id}`)).status).toBe(404);
    expect([...(await memberViews(a))]).toEqual([]);
    expect((await call(nigeria, 'GET', `/escalations/${id}`)).status).toBe(200);
    const viewed = { action: 'member.view', permission_key: 'safety.escalations' };
    expect([...(await memberViews(a))]).toEqual([{ ...viewed, admin_id: nigeria.adminId }]);
    expect([...(await memberViews(other))]).toEqual([{ ...viewed, admin_id: nigeria.adminId }]);
    // The escalation is not the target: the members are.
    expect(await auditOf(id)).toEqual([]);
    // A help escalation with no date shows one member: one row.
    const b = await member('NG', lagos);
    const help = await escalation(b, 'need_help', 1);
    expect((await call(nigeria, 'GET', `/escalations/${help}`)).status).toBe(200);
    expect(await auditOf(b)).toEqual(['member.view']);
  });

  test('P-1042 (TRX-818) R8: a number reveal needs users.pii.read covering the member, a fresh step-up and a reason; the coarse area keeps the desk rule', async () => {
    const a = await member('NG', lagos, phone('0011'));
    const [contact] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opt_in_sent_at, opted_in_at)
      VALUES (${a}::uuid, 'Kemi', '+2348039990051', 'sms', 'active', now(), now())
      RETURNING id::text AS id`);
    const id = await escalation(a, 'need_help', 1);
    const post = (who: Who, body: string, key: string = crypto.randomUUID()) =>
      app.request(`/admin/v1/escalations/${id}/reveal`, {
        method: 'POST',
        headers: {
          cookie: who.cookie,
          'cf-connecting-ip': '203.0.113.9',
          'idempotency-key': key,
          'content-type': 'application/json',
        },
        body,
      });
    const reveal = (who: Who, body: Json, key?: string) => post(who, JSON.stringify(body), key);
    const memberPhone = { reason, kind: 'member_phone' };
    const contactPhone = { reason, kind: 'contact_phone', trusted_contact_id: contact!.id };
    const area = { reason, kind: 'coarse_area' };

    // The desk without `users.pii.read`: 403 naming it for either number, and for a body that
    // cannot be read (fail closed); the coarse area still opens on the desk's permission.
    for (const body of [memberPhone, contactPhone]) {
      const refused = await reveal(ngNoPii, body);
      expect(refused.status).toBe(403);
      expect(await json(refused)).toMatchObject({ reason: 'permission' });
    }
    // An unreadable body is refused before the handler: the guard's reason check (P-1042 R11) asks
    // the desk permission's reason first, so it is a 422, never a reveal.
    expect((await post(ngNoPii, '{not json')).status).toBe(422);
    expect((await reveal(ngNoPii, area)).status).toBe(200);

    // `users.pii.read` for Ghana only: the Nigerian member's number is 404, as any scope miss.
    expect((await reveal(ngPiiGhana, memberPhone)).status).toBe(404);
    expect((await reveal(ngPiiGhana, contactPhone)).status).toBe(404);
    expect((await reveal(ngPiiGhana, area)).status).toBe(200);

    // A stale step-up: 403 reauth_required, and the Idempotency-Key is not spent: after a fresh
    // step-up the same key reveals the number.
    const stale = await makeAdmin('ngstale', { kind: 'country', value: 'NG' }, [
      'safety.escalations',
      'users.pii.read',
    ]);
    await database.db.execute(sql`
      UPDATE admin_sessions SET reauth_at = now() - interval '1 day'
       WHERE admin_id = ${stale.adminId}::uuid AND revoked_at IS NULL`);
    const key = crypto.randomUUID();
    const refused = await reveal(stale, memberPhone, key);
    expect(refused.status).toBe(403);
    expect(await json(refused)).toMatchObject({ reason: 'reauth_required' });
    expect((await reveal(stale, area)).status).toBe(200);
    // No reason: 422, also with the step-up fresh.
    await database.db.execute(sql`
      UPDATE admin_sessions SET reauth_at = now()
       WHERE admin_id = ${stale.adminId}::uuid AND revoked_at IS NULL`);
    expect((await reveal(stale, { kind: 'member_phone' })).status).toBe(422);
    expect(await json(await reveal(stale, memberPhone, key))).toEqual({
      kind: 'member_phone',
      phone: phone('0011'),
      coarse_area: null,
    });

    // Only what was revealed is audited: three areas and the one number.
    expect(await auditOf(id)).toEqual([
      'escalation.location.reveal',
      'escalation.location.reveal',
      'escalation.location.reveal',
      'escalation.member_phone.reveal',
    ]);
  });

  test('rule 30: a deactivated admin’s open escalations go to the admin picked where their scope covers them, else back to the desk; closed ones keep their assignee; a rerun moves none', async () => {
    // Its own admin: earlier tests assign escalations to the others.
    const leaver = (await makeAdmin('leaver', { kind: 'global' })).adminId;
    const open = await escalation(await member('NG', lagos), 'need_help', 3);
    const other = await escalation(await member('NG', lagos), 'missed_checkin', 3);
    const closed = await escalation(await member('NG', lagos), 'need_help', 3, {
      status: 'resolved',
    });
    const ghanaian = await escalation(await member('GH'), 'need_help', 3);
    const ids = sql`${`{${[open, other, closed, ghanaian].join(',')}}`}::uuid[]`;
    await database.db.execute(sql`UPDATE safety_escalations SET assigned_admin_id = ${leaver}::uuid
                                    WHERE id = ANY(${ids})`);
    const assigned = async () =>
      (
        await database.db.execute<{ id: string; a: string | null }>(sql`
          SELECT id::text AS id, assigned_admin_id::text AS a FROM safety_escalations
           WHERE id = ANY(${ids})`)
      ).reduce<Record<string, string | null>>((m, r) => ({ ...m, [r.id]: r.a }), {});
    const reassign = (to: string | null) =>
      withAdminTx(database, (tx) =>
        escalationReassigner.reassign(tx, {
          adminId: leaver,
          reassignTo: to,
          approvalId: crypto.randomUUID(),
        }),
      );
    expect(escalationReassigner.kind).toBe('safety_escalation');
    // To Nigeria's desk admin: the two Nigerian ones; the Ghanaian one, outside that scope, goes
    // back to the desk (coordinator, 16 Dec 2026: per escalation, never failing the deactivation).
    // To an admin holding safety.escalations only for Ghana and another permission globally: the
    // Ghanaian one goes to them, the Nigerian ones back to the desk (the cover is the desk
    // permission's own scope).
    const mixed = await makeAdmin('mixedr', { kind: 'country', value: 'GH' });
    const jobs = await makeAdmin('mixedrjobs', { kind: 'global' }, 'jobs.read');
    await database.db.execute(sql`
      INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
      SELECT ${mixed.adminId}::uuid, role_id, 'global' FROM admin_user_roles
       WHERE admin_id = ${jobs.adminId}::uuid`);
    expect(await reassign(mixed.adminId)).toBe(3);
    expect(await assigned()).toEqual({
      [open]: null,
      [other]: null,
      [closed]: leaver,
      [ghanaian]: mixed.adminId,
    });
    await database.db.execute(sql`UPDATE safety_escalations SET assigned_admin_id = ${leaver}::uuid
                                    WHERE id = ANY(${ids}) AND status <> 'resolved'`);
    expect(await reassign(nigeria.adminId)).toBe(3);
    expect(await assigned()).toEqual({
      [open]: nigeria.adminId,
      [other]: nigeria.adminId,
      [closed]: leaver,
      [ghanaian]: null,
    });
    expect(await reassign(nigeria.adminId)).toBe(0);
    await database.db.execute(sql`UPDATE safety_escalations SET assigned_admin_id = ${leaver}::uuid
                                    WHERE id = ${open}::uuid`);
    expect(await reassign(null)).toBe(1);
    expect((await assigned())[open]).toBeNull();
  });
});
