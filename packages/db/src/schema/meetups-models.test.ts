import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { eq, getTableName, inArray, sql } from 'drizzle-orm';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { createDatabase, type Database } from '../client';
import { databaseReady, withSharedTablesLock } from '../test-env';
import { type Tx, withWorkerTx } from '../transactions';
import { adminUsers } from './admin';
import { users } from './identity';
import {
  checkinStatus,
  escalationKind,
  meetupFeedback,
  meetupJoinRule,
  meetupKind,
  meetupRsvps,
  meetups,
  meetupShares,
  meetupStatus,
  meetupTimeProposals,
  rsvpStatus,
  safetyCheckins,
  safetyEscalations,
  safetyEscalationUpdates,
  trustedContacts,
  trustedStatus,
  venues,
} from './meetups';
import { conversations } from './messaging';
import { trustedContactMessages } from './notifications';

// MOD-13-DB-01 (P-0541): the meet-up and safety models match their tables on PostgreSQL 16 column
// for column (name, type, nullability, whether a default exists), the enums match pg_enum, and the
// models write and read back with the database's defaults. The worker login (it bypasses row-level
// security) reads the catalogue and writes the fixtures in transactions that are rolled back; the
// synthetic member is deleted in afterAll.
const url = process.env.WORKER_DATABASE_URL;
const ready = databaseReady({ WORKER_DATABASE_URL: url });

const TABLES: PgTable[] = [
  venues,
  meetups,
  meetupRsvps,
  meetupTimeProposals,
  meetupFeedback,
  trustedContacts,
  trustedContactMessages,
  meetupShares,
  safetyCheckins,
  safetyEscalations,
  safetyEscalationUpdates,
];

const ENUMS: { enumName: string; enumValues: readonly string[] }[] = [
  meetupKind,
  meetupStatus,
  meetupJoinRule,
  rsvpStatus,
  trustedStatus,
  checkinStatus,
  escalationKind,
];

interface ColumnShape {
  name: string;
  type: string;
  notNull: boolean;
  hasDefault: boolean;
}

let worker: Database;
const made: string[] = [];

class Rollback extends Error {}
/** Runs `fn` in a worker transaction that is always rolled back; returns what `fn` returned. */
const rolledBack = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  await withWorkerTx(worker, async (tx) => {
    value = await fn(tx);
    throw new Rollback();
  }).catch((error: unknown) => {
    if (!(error instanceof Rollback)) throw error;
  });
  return value as T;
};

beforeAll(() => {
  if (!ready) return;
  worker = createDatabase({
    url: url ?? '',
    surface: 'worker',
    appEnv: 'staging',
    max: 1,
    applicationName: 'db-tests',
  });
});

afterAll(async () => {
  if (ready && made.length > 0) {
    // Deleting users cascades into partitioned tables: wait for partition DDL of other suites.
    await withSharedTablesLock(async () => {
      await worker.db.delete(users).where(inArray(users.id, made));
    });
  }
  if (ready) await worker.close();
}, 120_000);

describe.skipIf(!ready)('MOD-13 meet-up and safety models on PostgreSQL', () => {
  test.each(TABLES.map((table) => [getTableName(table), table] as const))(
    '%s: the model columns are the table columns (name, type, null, default)',
    async (name, table) => {
      const model: ColumnShape[] = getTableConfig(table)
        .columns.map((column) => ({
          name: column.name,
          type: column.getSQLType().replace(', ', ','),
          notNull: column.notNull,
          hasDefault: column.hasDefault || column.generated !== undefined,
        }))
        .sort((x, y) => x.name.localeCompare(y.name));
      // An identity column (help_categories.id) has no default expression but is filled in.
      const database = await worker.db.execute<ColumnShape & Record<string, unknown>>(sql`
        SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
               a.attnotnull AS "notNull", (a.atthasdef OR a.attidentity <> '') AS "hasDefault"
          FROM pg_attribute a
         WHERE a.attrelid = ${name}::regclass AND a.attnum > 0 AND NOT a.attisdropped
         ORDER BY a.attname`);
      expect(model).toEqual(
        [...database].sort((x, y) => x.name.localeCompare(y.name)) as ColumnShape[],
      );
    },
  );

  test.each(TABLES.map((table) => [getTableName(table), table] as const))(
    '%s: the primary key is the modelled one',
    async (name, table) => {
      const config = getTableConfig(table);
      const modelled = [
        ...config.columns.filter((column) => column.primary).map((column) => column.name),
        ...config.primaryKeys.flatMap((key) => key.columns.map((column) => column.name)),
      ];
      const rows = await worker.db.execute<{ name: string }>(sql`
        SELECT a.attname AS name
          FROM pg_index i
          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
         WHERE i.indrelid = ${name}::regclass AND i.indisprimary
         ORDER BY array_position(i.indkey::int2[], a.attnum)`);
      expect(modelled).toEqual(rows.map((row) => row.name));
    },
  );

  test.each(ENUMS.map((pgEnum) => [pgEnum.enumName, pgEnum] as const))(
    'enum %s: the model values are the database labels, in order',
    async (name, pgEnum) => {
      const rows = await worker.db.execute<{ label: string }>(sql`
        SELECT e.enumlabel AS label FROM pg_enum e
         WHERE e.enumtypid = ${name}::regtype ORDER BY e.enumsortorder`);
      expect([...pgEnum.enumValues]).toEqual(rows.map((row) => row.label));
    },
  );

  test('a venue, a date meet-up and its RSVP, check-in, share and escalation read back with the defaults', async () => {
    const pair: string[] = [];
    for (const name of ['A', 'B']) {
      const [member] = await worker.db
        .insert(users)
        .values({
          email: `mod13-db01-${randomUUID()}@example.test`,
          firstName: `Synthetic ${name}`,
        })
        .returning({ id: users.id });
      made.push(member!.id);
      pair.push(member!.id);
    }
    const [low, high] = pair[0]! < pair[1]! ? [pair[0]!, pair[1]!] : [pair[1]!, pair[0]!];
    const read = await rolledBack(async (tx) => {
      const [admin] = await tx
        .insert(adminUsers)
        .values({
          email: `mod13-db01-${randomUUID()}@1minit.com`,
          fullName: 'Synthetic Desk',
          displayName: 'Desk',
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
        })
        .returning({ id: adminUsers.id });
      const [venue] = await tx
        .insert(venues)
        .values({
          name: 'Synthetic cafe',
          category: 'cafe',
          location: { longitude: 3.4219, latitude: 6.4281 },
        })
        .returning();
      const [conversation] = await tx
        .insert(conversations)
        .values({ kind: 'direct_spec', userA: low, userB: high, state: 'open' })
        .returning({ id: conversations.id });
      const starts = new Date(Date.now() + 86_400_000);
      const [meetup] = await tx
        .insert(meetups)
        .values({
          kind: 'date',
          title: 'Coffee',
          createdBy: low,
          conversationId: conversation!.id,
          venueId: venue!.id,
          startsAt: starts,
          endsAt: new Date(starts.getTime() + 7_200_000),
        })
        .returning();
      const [rsvp] = await tx
        .insert(meetupRsvps)
        .values({ meetupId: meetup!.id, userId: high })
        .returning();
      const [proposal] = await tx
        .insert(meetupTimeProposals)
        .values({ meetupId: meetup!.id, proposedBy: high, startsAt: starts })
        .returning();
      const [felt] = await tx
        .insert(meetupFeedback)
        .values({ meetupId: meetup!.id, userId: low, feeling: 'great' })
        .returning();
      const [contact] = await tx
        .insert(trustedContacts)
        .values({ userId: low, name: 'Sister', phone: '+2348000000001' })
        .returning();
      const [text] = await tx
        .insert(trustedContactMessages)
        .values({
          trustedContactId: contact!.id,
          meetupId: meetup!.id,
          direction: 'outbound',
          kind: 'opt_in_request',
        })
        .returning();
      const [share] = await tx
        .insert(meetupShares)
        .values({
          meetupId: meetup!.id,
          userId: low,
          trustedContactId: contact!.id,
          tokenHash: new Uint8Array(32).fill(7),
          expiresAt: new Date(starts.getTime() + 86_400_000),
        })
        .returning();
      const due = new Date(starts.getTime() + 7_200_000);
      const [checkin] = await tx
        .insert(safetyCheckins)
        .values({
          meetupId: meetup!.id,
          userId: low,
          dueAt: due,
          respondBy: new Date(due.getTime() + 15 * 60_000),
        })
        .returning();
      const [escalation] = await tx
        .insert(safetyEscalations)
        .values({
          userId: low,
          kind: 'missed_checkin',
          checkinId: checkin!.id,
          meetupId: meetup!.id,
        })
        .returning();
      const [update] = await tx
        .insert(safetyEscalationUpdates)
        .values({ escalationId: escalation!.id, adminId: admin!.id, kind: 'acknowledged' })
        .returning();
      const [again] = await tx.select().from(meetups).where(eq(meetups.id, meetup!.id));
      const [point] = await tx.execute<{ lon: number; lat: number }>(sql`
        SELECT ST_X(location::geometry) AS lon, ST_Y(location::geometry) AS lat
          FROM venues WHERE id = ${venue!.id}`);
      return {
        venue,
        meetup,
        again,
        rsvp,
        proposal,
        felt,
        contact,
        text,
        share,
        checkin,
        escalation,
        update,
        point,
      };
    });
    expect(read.venue).toMatchObject({
      tags: [],
      isPublicPlace: true,
      isActive: true,
      googlePlaceId: null,
    });
    expect(read.point).toEqual({ lon: 3.4219, lat: 6.4281 });
    expect(read.meetup).toMatchObject({
      status: 'proposed',
      joinRule: 'verified_only',
      shareWithTrusted: true,
      capacity: null,
      cancelledByKind: null,
    });
    expect(read.again).toEqual(read.meetup);
    expect(read.rsvp).toMatchObject({
      status: 'invited',
      addedToCalendar: false,
      respondedAt: null,
    });
    expect(read.proposal).toMatchObject({ status: 'pending' });
    expect(read.felt).toMatchObject({ feeling: 'great' });
    expect(read.contact).toMatchObject({
      channel: 'whatsapp',
      status: 'waiting_opt_in',
      relationship: null,
    });
    expect(read.text).toMatchObject({ status: 'queued', channel: null });
    expect(read.share).toMatchObject({ viewCount: 0, firstViewedAt: null, revokedAt: null });
    expect(read.checkin).toMatchObject({
      status: 'scheduled',
      snoozeCount: 0,
      lastCoarseLocation: null,
    });
    expect(read.escalation).toMatchObject({ status: 'open', outcome: null });
    expect(read.escalation!.publicRef).toMatch(/^SE-\d+$/);
    expect(read.update).toMatchObject({ kind: 'acknowledged', note: null });
  });

  test('0141: the three MOD-13 rate-limit policies, as the plan gives them (GAP-MOD13-07)', async () => {
    const rows = await worker.db.execute<Record<string, unknown>>(sql`
      SELECT key, scope, max_requests, window_seconds, lockout_seconds, applies_to
        FROM rate_limit_policies
       WHERE key IN ('share.read', 'trusted_contacts.add', 'safety.help') ORDER BY key`);
    expect([...rows]).toEqual([
      {
        key: 'safety.help',
        scope: 'account',
        max_requests: 5,
        window_seconds: 3600,
        lockout_seconds: null,
        applies_to: 'POST /v1/safety/help',
      },
      {
        key: 'share.read',
        scope: 'ip',
        max_requests: 30,
        window_seconds: 3600,
        lockout_seconds: null,
        applies_to: 'GET /public/v1/share/*',
      },
      {
        key: 'trusted_contacts.add',
        scope: 'account',
        max_requests: 5,
        window_seconds: 86400,
        lockout_seconds: null,
        applies_to: 'POST /v1/me/trusted-contacts',
      },
    ]);
  });

  test('0141: MOD-13 jobs carry their UTC cron; the location purge is destructive and never run on demand', async () => {
    const rows = await worker.db.execute<Record<string, unknown>>(sql`
      SELECT name, cron, run_now_allowed, is_destructive FROM worker_jobs
       WHERE name IN ('meetup.reminders', 'checkin.due', 'checkin.escalate', 'share_links.expire',
                      'safety.location.purge')
       ORDER BY name`);
    expect([...rows]).toEqual([
      { name: 'checkin.due', cron: '* * * * *', run_now_allowed: false, is_destructive: false },
      {
        name: 'checkin.escalate',
        cron: '* * * * *',
        run_now_allowed: false,
        is_destructive: false,
      },
      {
        name: 'meetup.reminders',
        cron: '*/15 * * * *',
        run_now_allowed: false,
        is_destructive: false,
      },
      {
        name: 'safety.location.purge',
        cron: '40 3 * * *',
        run_now_allowed: false,
        is_destructive: true,
      },
      {
        name: 'share_links.expire',
        cron: '35 * * * *',
        run_now_allowed: false,
        is_destructive: false,
      },
    ]);
  });
});
