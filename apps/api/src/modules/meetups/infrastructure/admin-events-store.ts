import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { scopeAllows, withAuditedAdminTx, type Scope } from '../../admin-access';
import { postgresGroupCardWrites } from '../../groups';
import type {
  AdminActor,
  AdminEvents,
  AdminEventCancelInput,
  AdminVenueCreateInput,
  AdminVenuePatchInput,
} from '../application/admin-events';

// A18 group events and venues on PostgreSQL (MOD-13-API-10a, P-0849; rules 25–27). The admin
// login reads and writes the rows directly (it bypasses row security; permission and scope are
// enforced here, and every write is audited in its own transaction), as A15's store does.
//
// Scope: an event offers its group's city (and that city's country); a venue its own city. A row
// with no city is visible to a global scope only. Outside the scopes: 404, never 403.
//
// Rule 26 "notifies members": the members going are counted and recorded in the audit row, and
// nothing is queued yet. Member notifications need a template with published copy (the copy
// contract, `notification-copy.test.ts`: every template row has its en copy), and the
// event-cancelled notice has none: it is added to GAP-MOD13-06's unseeded notices, as P-0623 did
// for the expiry notice and the EV6 prompt. The group card cannot carry the cancel:
// `post_group_system_message()` (0171) refuses a cancelled meet-up and posts one card per meet-up,
// which shows the meet-up's own state (P-0849 finding). The cancel unpins that card in the same
// transaction (P-1288, GAP-MOD12-42); no frame goes from the admin login (clients refetch).

const PAGE = 20;
/** P-1007 (TRX-783): the events and venues lists' default page, within the contract's 1..100. */
export const ADMIN_EVENTS_PAGE_SETTINGS = {
  'meetup.admin_page_size': { fallback: PAGE, min: 1, max: 100 },
} as const;
const rows = async <T>(tx: Tx | Database['db'], query: SQL) =>
  (await tx.execute(query)) as unknown as T[];
const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** A list's scope condition on a country and a city column (global: everything). */
const scopeCondition = (scopes: readonly Scope[], country: SQL, cityId: SQL): SQL => {
  const parts: SQL[] = [];
  for (const scope of scopes) {
    if (scope.kind === 'global') return sql`true`;
    if (scope.kind === 'country' && scope.value) parts.push(sql`${country} = ${scope.value}`);
    if (scope.kind === 'city' && scope.value) parts.push(sql`${cityId}::text = ${scope.value}`);
  }
  return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` OR `)})`;
};

const covers = (actor: AdminActor, country: string | null, cityId: number | null) =>
  scopeAllows(
    actor.scopes,
    { country, city: cityId === null ? null : String(cityId) },
    actor.adminId,
  );

// ---- cursors ----

const encode = (list: string, values: (string | number)[]) =>
  Buffer.from(JSON.stringify({ l: list, v: values })).toString('base64url');
const decode = (list: string, cursor: string): [string, string] => {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      l?: unknown;
      v?: unknown;
    };
    const v = parsed.v;
    if (
      parsed.l === list &&
      Array.isArray(v) &&
      v.length === 2 &&
      typeof v[0] === 'string' &&
      typeof v[1] === 'string' &&
      /^[0-9a-f-]{36}$/.test(v[1])
    ) {
      return [v[0], v[1]];
    }
  } catch {
    // Refused below.
  }
  throw new ProblemError('validation', { detail: 'The cursor does not belong to this list' });
};

// ---- events ----

interface EventRow {
  id: string;
  kind: 'group';
  title: string;
  cost_note: string | null;
  created_by: string;
  group_id: string;
  venue_id: string;
  venue_name: string;
  venue_area: string | null;
  venue_category: string;
  venue_busy: string | null;
  latitude: number;
  longitude: number;
  starts_at: string;
  ends_at: string;
  capacity: number | null;
  join_rule: string;
  status: string;
  share_with_trusted: boolean;
  invite_expires_at: string | null;
  cancelled_at: string | null;
  cancel_reason_code: string | null;
  going_count: number;
  country: string | null;
  city_id: number | null;
}

const EVENT = sql`
  SELECT m.id::text AS id, m.kind::text AS kind, m.title, m.cost_note,
         m.created_by::text AS created_by, m.group_id::text AS group_id,
         v.id::text AS venue_id, v.name AS venue_name, v.area AS venue_area,
         v.category AS venue_category, v.busy_hours_note AS venue_busy,
         ST_Y(v.location::geometry) AS latitude, ST_X(v.location::geometry) AS longitude,
         ${iso(sql`m.starts_at`)} AS starts_at, ${iso(sql`m.ends_at`)} AS ends_at, m.capacity,
         m.join_rule::text AS join_rule, m.status::text AS status, m.share_with_trusted,
         ${iso(sql`m.invite_expires_at`)} AS invite_expires_at,
         ${iso(sql`m.cancelled_at`)} AS cancelled_at, m.cancel_reason_code,
         (SELECT count(*)::int FROM meetup_rsvps r
           WHERE r.meetup_id = m.id AND r.status = 'going') AS going_count,
         c.country::text AS country, g.city_id
    FROM meetups m
    JOIN venues v ON v.id = m.venue_id
    JOIN groups g ON g.id = m.group_id
    LEFT JOIN cities c ON c.id = g.city_id`;

const eventView = (r: EventRow) => ({
  id: r.id,
  kind: r.kind,
  title: r.title,
  cost_note: r.cost_note,
  created_by: r.created_by,
  group_id: r.group_id,
  venue: {
    id: r.venue_id,
    name: r.venue_name,
    area: r.venue_area,
    category: r.venue_category,
    busy_hours_note: r.venue_busy,
    location: { latitude: Number(r.latitude), longitude: Number(r.longitude) },
  },
  starts_at: r.starts_at,
  ends_at: r.ends_at,
  capacity: r.capacity === null ? null : Number(r.capacity),
  join_rule: r.join_rule,
  status: r.status,
  share_with_trusted: r.share_with_trusted,
  invite_expires_at: r.invite_expires_at,
  cancelled_at: r.cancelled_at,
  cancel_reason_code: r.cancel_reason_code,
  going_count: Number(r.going_count),
});

/** One group event the admin's scopes cover; a date or anything outside them is 404 (rule 25). */
const loadEvent = async (tx: Tx, actor: AdminActor, id: string, lock: boolean) => {
  const [row] = await rows<EventRow>(
    tx,
    sql`${EVENT} WHERE m.id = ${id}::uuid AND m.kind = 'group' ${lock ? sql`FOR UPDATE OF m` : sql``}`,
  );
  if (!row || !covers(actor, row.country, row.city_id === null ? null : Number(row.city_id))) {
    throw new ProblemError('not_found');
  }
  return row;
};

// ---- venues ----

interface VenueRow {
  id: string;
  name: string;
  area: string | null;
  category: string;
  busy_hours_note: string | null;
  latitude: number;
  longitude: number;
  google_place_id: string | null;
  city_id: number | null;
  tags: string[];
  is_active: boolean;
  created_at: string;
  updated_at: string;
  country: string | null;
}

const VENUE = sql`
  SELECT v.id::text AS id, v.name, v.area, v.category, v.busy_hours_note,
         ST_Y(v.location::geometry) AS latitude, ST_X(v.location::geometry) AS longitude,
         v.google_place_id, v.city_id, v.tags, v.is_active,
         ${iso(sql`v.created_at`)} AS created_at, ${iso(sql`v.updated_at`)} AS updated_at,
         c.country::text AS country
    FROM venues v LEFT JOIN cities c ON c.id = v.city_id`;

const venueView = (r: VenueRow) => ({
  id: r.id,
  name: r.name,
  area: r.area,
  category: r.category,
  busy_hours_note: r.busy_hours_note,
  location: { latitude: Number(r.latitude), longitude: Number(r.longitude) },
  google_place_id: r.google_place_id,
  city_id: r.city_id === null ? null : Number(r.city_id),
  tags: r.tags ?? [],
  is_active: r.is_active,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

const loadVenue = async (tx: Tx | Database['db'], actor: AdminActor, id: string, lock: boolean) => {
  const [row] = await rows<VenueRow>(
    tx,
    sql`${VENUE} WHERE v.id = ${id}::uuid ${lock ? sql`FOR UPDATE OF v` : sql``}`,
  );
  if (!row || !covers(actor, row.country, row.city_id === null ? null : Number(row.city_id))) {
    throw new ProblemError('not_found');
  }
  return row;
};

/** A city the admin may place a venue in: its country, or 422 for an unknown city. */
const cityCountry = async (tx: Tx, cityId: number): Promise<string> => {
  const [row] = await rows<{ country: string }>(
    tx,
    sql`SELECT country::text AS country FROM cities WHERE id = ${cityId}`,
  );
  if (!row) {
    throw new ProblemError('validation', {
      errors: [{ path: 'city_id', code: 'invalid_format', message: 'No such city' }],
    });
  }
  return row.country;
};

/** The venue's city must be one the admin's scopes cover (no city: a global scope only). */
const placeAllowed = async (tx: Tx, actor: AdminActor, cityId: number | null) => {
  const country = cityId === null ? null : await cityCountry(tx, cityId);
  if (!covers(actor, country, cityId)) {
    throw new ProblemError('validation', {
      errors: [
        {
          path: 'city_id',
          code: 'not_allowed',
          message: 'The venue must be in a city your scopes cover',
        },
      ],
    });
  }
};

/** The database's refusals of a venue write, as field errors (never a 500). */
const venueWrite = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    const code = (error as { cause?: { code?: string } }).cause?.code;
    if (code === '23505') {
      throw new ProblemError('validation', {
        errors: [
          {
            path: 'google_place_id',
            code: 'invalid_format',
            message: 'A venue with this place id exists',
          },
        ],
      });
    }
    if (code === '23514') {
      throw new ProblemError('validation', { detail: 'The venue breaks a rule of the table' });
    }
    throw error;
  }
};

const point = (p: { latitude: number; longitude: number }) =>
  sql`ST_SetSRID(ST_MakePoint(${p.longitude}, ${p.latitude}), 4326)::geography`;

const VENUE_PLAIN = [
  'name',
  'area',
  'city_id',
  'category',
  'busy_hours_note',
  'is_active',
  'google_place_id',
  'location',
];
const EVENT_PLAIN = ['status', 'cancel_reason_code', 'cancelled_by_kind', 'members_going'];

const auditVenue = (r: VenueRow) => ({
  name: r.name,
  area: r.area,
  city_id: r.city_id === null ? null : Number(r.city_id),
  category: r.category,
  busy_hours_note: r.busy_hours_note,
  is_active: r.is_active,
  google_place_id: r.google_place_id,
  location: { latitude: Number(r.latitude), longitude: Number(r.longitude) },
});

export const postgresAdminEventsStore = (
  database: Database,
  /** `meetup.admin_page_size`, read per list (P-1007); else 20. */
  pageSize: () => number = () => PAGE,
): AdminEvents => ({
  events: (actor, query) =>
    database.db.transaction(async (tx) => {
      const limit = query.limit ?? pageSize();
      const upcoming = (query.when ?? 'upcoming') === 'upcoming';
      const list = upcoming ? 'admin.events.upcoming' : 'admin.events.recent';
      const where: SQL[] = [
        // Rule 25: group meet-ups only, so a date never appears.
        sql`m.kind = 'group'`,
        scopeCondition(actor.scopes, sql`c.country::text`, sql`g.city_id`),
        upcoming ? sql`m.ends_at > now()` : sql`m.ends_at <= now()`,
      ];
      if (query.cursor) {
        const [startsAt, id] = decode(list, query.cursor);
        where.push(
          upcoming
            ? sql`(m.starts_at, m.id) > (${startsAt}::timestamptz, ${id}::uuid)`
            : sql`(m.starts_at, m.id) < (${startsAt}::timestamptz, ${id}::uuid)`,
        );
      }
      const found = await rows<EventRow>(
        tx,
        sql`${EVENT} WHERE ${sql.join(where, sql` AND `)}
             ORDER BY m.starts_at ${upcoming ? sql`ASC` : sql`DESC`}, m.id ${upcoming ? sql`ASC` : sql`DESC`}
             LIMIT ${limit + 1}`,
      );
      const page = found.slice(0, limit);
      const last = page.at(-1);
      return {
        items: page.map(eventView),
        next_cursor: found.length > limit && last ? encode(list, [last.starts_at, last.id]) : null,
      };
    }),

  cancelEvent: (actor, id, input: AdminEventCancelInput) =>
    withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const row = await loadEvent(tx, actor, id, true);
      const [state] = await rows<{ ended: boolean }>(
        tx,
        sql`SELECT ends_at <= now() AS ended FROM meetups WHERE id = ${id}::uuid`,
      );
      if (
        row.status === 'cancelled' ||
        row.status === 'completed' ||
        row.status === 'expired' ||
        state?.ended === true
      ) {
        throw new ProblemError('illegal_state', {
          detail: 'The event has ended or is already cancelled',
        });
      }
      await tx.execute(sql`
        UPDATE meetups
           SET status = 'cancelled', cancelled_at = now(), cancelled_by_kind = 'admin',
               cancelled_by_admin = ${actor.adminId}::uuid,
               cancel_reason_code = ${input.reason_code}, cancel_note = ${input.note ?? null}
         WHERE id = ${id}::uuid`);
      await tx.execute(sql`
        UPDATE meetup_time_proposals SET status = 'declined'
         WHERE meetup_id = ${id}::uuid AND status = 'pending'`);
      await tx.execute(sql`
        UPDATE safety_checkins SET status = 'cancelled'
         WHERE meetup_id = ${id}::uuid AND status IN ('scheduled', 'due', 'snoozed')`);
      await tx.execute(sql`
        UPDATE meetup_shares SET revoked_at = now()
         WHERE meetup_id = ${id}::uuid AND revoked_at IS NULL`);
      await postgresGroupCardWrites.unpinAsStaff(tx, row.group_id, id);
      const after = await loadEvent(tx, actor, id, false);
      await audit({
        action: 'event.cancel',
        targetType: 'meetup',
        targetId: id,
        before: { status: row.status },
        after: {
          status: after.status,
          cancel_reason_code: after.cancel_reason_code,
          cancelled_by_kind: 'admin',
          cancel_note: input.note ?? null,
          // Rule 26: who is to be told once the notice has its copy (GAP-MOD13-06).
          members_going: after.going_count,
        },
        plain: EVENT_PLAIN,
      });
      return eventView(after);
    }),

  venues: (actor, query) =>
    database.db.transaction(async (tx) => {
      const limit = query.limit ?? pageSize();
      const list = 'admin.venues.name';
      const where: SQL[] = [scopeCondition(actor.scopes, sql`c.country::text`, sql`v.city_id`)];
      if (query.q !== undefined) {
        const pattern = `%${query.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
        where.push(sql`v.name ILIKE ${pattern}`);
      }
      if (query.category !== undefined) where.push(sql`v.category = ${query.category}`);
      if (query.city_id !== undefined) where.push(sql`v.city_id = ${query.city_id}`);
      if (query.active !== undefined) where.push(sql`v.is_active = ${query.active}`);
      if (query.cursor) {
        const [name, id] = decode(list, query.cursor);
        where.push(sql`(v.name, v.id) > (${name}, ${id}::uuid)`);
      }
      const found = await rows<VenueRow>(
        tx,
        sql`${VENUE} WHERE ${sql.join(where, sql` AND `)}
             ORDER BY v.name, v.id LIMIT ${limit + 1}`,
      );
      const page = found.slice(0, limit);
      const last = page.at(-1);
      return {
        items: page.map(venueView),
        next_cursor: found.length > limit && last ? encode(list, [last.name, last.id]) : null,
      };
    }),

  venue: (actor, id) =>
    database.db.transaction(async (tx) => venueView(await loadVenue(tx, actor, id, false))),

  createVenue: (actor, input: AdminVenueCreateInput) =>
    venueWrite(() =>
      withAuditedAdminTx(database, actor.context, async (tx, audit) => {
        await placeAllowed(tx, actor, input.city_id ?? null);
        // Rule 27: no field says a venue is not a public place; the table's CHECK keeps it so.
        const [made] = await rows<{ id: string }>(
          tx,
          sql`INSERT INTO venues (name, area, city_id, category, location, busy_hours_note,
                                  google_place_id)
              VALUES (${input.name}, ${input.area ?? null}, ${input.city_id ?? null},
                      ${input.category}, ${point(input.location)}, ${input.busy_hours_note ?? null},
                      ${input.google_place_id ?? null})
              RETURNING id::text AS id`,
        );
        const after = await loadVenue(tx, actor, made!.id, false);
        await audit({
          action: 'venue.create',
          targetType: 'venue',
          targetId: after.id,
          before: null,
          after: auditVenue(after),
          plain: VENUE_PLAIN,
        });
        return venueView(after);
      }),
    ),

  updateVenue: (actor, id, input: AdminVenuePatchInput, expected: string) =>
    venueWrite(() =>
      withAuditedAdminTx(database, actor.context, async (tx, audit) => {
        const before = await loadVenue(tx, actor, id, true);
        // If-Match: compared under the row lock, before anything is written.
        if (before.updated_at !== expected) {
          throw new ProblemError('precondition_failed', {
            detail: 'The resource changed since it was read.',
          });
        }
        if (input.city_id !== undefined) await placeAllowed(tx, actor, input.city_id);
        const set: SQL[] = [sql`updated_at = now()`];
        if (input.name !== undefined) set.push(sql`name = ${input.name}`);
        if (input.area !== undefined) set.push(sql`area = ${input.area}`);
        if (input.city_id !== undefined) set.push(sql`city_id = ${input.city_id}`);
        if (input.category !== undefined) set.push(sql`category = ${input.category}`);
        if (input.location !== undefined) set.push(sql`location = ${point(input.location)}`);
        if (input.busy_hours_note !== undefined) {
          set.push(sql`busy_hours_note = ${input.busy_hours_note}`);
        }
        if (input.is_active !== undefined) set.push(sql`is_active = ${input.is_active}`);
        await tx.execute(sql`UPDATE venues SET ${sql.join(set, sql`, `)} WHERE id = ${id}::uuid`);
        const after = await loadVenue(tx, actor, id, false);
        await audit({
          // `is_active: false` deactivates: its own audit event (the contract).
          action:
            input.is_active === false && before.is_active ? 'venue.deactivate' : 'venue.update',
          targetType: 'venue',
          targetId: id,
          before: auditVenue(before),
          after: auditVenue(after),
          plain: VENUE_PLAIN,
        });
        return venueView(after);
      }),
    ),
});
