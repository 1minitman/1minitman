import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';
import { withRemoteConfigForTest } from './test-fixtures';

// Proves migration 0172_meetup_shares.sql (MOD-13-API-06, P-0577; TRX-362; rules 16, 17, 19): an
// accepted date whose creator chose to share gives each of the creator's active contacts one share
// and one date_shared message; its link works only once a token is minted for it (the sender job),
// a newer token kills the older one, and a new time moves the expiry. Each case runs in an owner
// transaction that is rolled back.

const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
// Letters only for a group name: ck_groups_name_contact refuses a run of five digits.
const word = run.replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!);
let n = 0;
const HOUR = 3_600_000;

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

/** One call as the member API with `member` set: its first column, or "SQLSTATE message". */
const as = async (tx: Tx, member: string | null, query: string, params: unknown[] = []) => {
  await tx`SAVEPOINT c`;
  try {
    await tx`SELECT set_config('app.user_id', ${member ?? ''}, true)`;
    await tx.unsafe('SET LOCAL ROLE app_api');
    const rows = await tx.unsafe(query, params as never[]);
    await tx`RESET ROLE`;
    await tx`SELECT set_config('app.user_id', '', true)`;
    await tx`RELEASE SAVEPOINT c`;
    const first = rows[0] as Record<string, unknown> | undefined;
    return first ? Object.values(first)[0] : undefined;
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT c`;
    const e = error as { code?: string; message?: string };
    return `${e.code} ${e.message}`;
  }
};

const inHours = (h: number) => new Date(Date.now() + h * HOUR).toISOString();

const CREATE = `SELECT create_meetup($1::uuid, $2::meetup_kind_t, $3, NULL, $4::uuid, $5::timestamptz,
  $6::timestamptz, $7::uuid, $8::uuid, $9::int, $10::meetup_join_rule_t, true, NULL)::text`;

/**
 * A and B: an open conversation (A holds its slot). C: verified, D: not verified. A owns a group
 * where E is an admin and C, D are members. One active and one inactive venue.
 */
const world = async (tx: Tx) => {
  const person = async (name: string, verified = true) => {
    n += 1;
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO users (email, first_name, country, is_verified, verified_at)
      VALUES (${`sh.${run}.${n}@example.test`}, ${name}, 'NG', ${verified},
              ${verified ? new Date() : null})
      RETURNING id::text AS id`;
    return row!.id;
  };
  const A = await person('Ada');
  const B = await person('Bola');
  const C = await person('Chi');
  const D = await person('Dayo', false);
  const E = await person('Emeka');
  const [venue] = await tx<{ id: string }[]>`
    INSERT INTO venues (name, area, category, location)
    VALUES ('Synthetic cafe', 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
    RETURNING id::text AS id`;
  const [closedVenue] = await tx<{ id: string }[]>`
    INSERT INTO venues (name, area, category, location, is_active)
    VALUES ('Closed cafe', 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)', false)
    RETURNING id::text AS id`;
  const conversation = async (x: string, y: string, state = 'open') => {
    const [low, high] = x < y ? [x, y] : [y, x];
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, state, closed_at, closed_reason)
      VALUES ('direct_spec', ${low}, ${high}, ${state}::conversation_state_t,
              ${state === 'closed' ? new Date() : null}, ${state === 'closed' ? 'unmatched' : null})
      RETURNING id::text AS id`;
    await tx`
      INSERT INTO conversation_participants (conversation_id, user_id, holds_slot, slot_acquired_at)
      VALUES (${row!.id}, ${x}, true, now()), (${row!.id}, ${y}, true, now())`;
    return row!.id;
  };
  const chat = await conversation(A, B);
  const [group] = await tx<{ id: string }[]>`
    INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
    VALUES (${A}, ${`Readers ${word}`}, 'active', now()) RETURNING id::text AS id`;
  for (const [member, role] of [
    [A, 'owner'],
    [E, 'admin'],
    [C, 'member'],
    [D, 'member'],
  ] as const) {
    await tx`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${group!.id}, ${member}, ${role}::group_role_t, 'active', now())
      ON CONFLICT (group_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'`;
  }
  return {
    A,
    B,
    C,
    D,
    E,
    venue: venue!.id,
    closedVenue: closedVenue!.id,
    chat,
    group: group!.id,
    conversation,
  };
};

type World = Awaited<ReturnType<typeof world>>;

const date = (tx: Tx, w: World, actor: string, over: Record<string, unknown> = {}) => {
  const o = { venue: w.venue, starts: inHours(24), ends: null, chat: w.chat, ...over };
  return as(tx, actor, CREATE, [
    actor,
    'date',
    'Coffee',
    o.venue,
    o.starts,
    o.ends,
    o.chat,
    null,
    null,
    null,
  ]);
};
const event = (tx: Tx, w: World, actor: string, over: Record<string, unknown> = {}) => {
  const o = { capacity: null, rule: null, ...over };
  return as(tx, actor, CREATE, [
    actor,
    'group',
    'Book club',
    w.venue,
    inHours(48),
    null,
    null,
    w.group,
    o.capacity,
    o.rule,
  ]);
};
const respond = (tx: Tx, actor: string, meetup: string, status: string) =>
  as(
    tx,
    actor,
    `SELECT o_rsvp_status::text || ' ' || o_meetup_status::text
       FROM respond_meetup($1::uuid, $2::uuid, $3::rsvp_status_t, true)`,
    [actor, meetup, status],
  );
const _propose = (tx: Tx, actor: string, meetup: string, startsAt: string) =>
  as(
    tx,
    actor,
    `SELECT o_proposal_id::text FROM propose_meetup_time($1::uuid, $2::uuid, $3::timestamptz)`,
    [actor, meetup, startsAt],
  );
const cancel = (tx: Tx, actor: string, meetup: string) =>
  as(tx, actor, `SELECT cancel_meetup($1::uuid, $2::uuid, 'Plans changed')::text`, [actor, meetup]);
const meetupRow = async (tx: Tx, id: string) => {
  const [row] = await tx<
    {
      status: string;
      starts_at: Date;
      ends_at: Date;
      invite_expires_at: Date | null;
      cancel_reason_code: string | null;
    }[]
  >`SELECT status::text AS status, starts_at, ends_at, invite_expires_at, cancel_reason_code
      FROM meetups WHERE id = ${id}::uuid`;
  return row!;
};

const HOUR_MS = 3_600_000;
const contact = async (tx: Tx, user: string, k: number, status: 'active' | 'waiting_opt_in') => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opt_in_sent_at, opted_in_at)
    VALUES (${user}::uuid, 'Contact', ${`+23480${String(40000000 + k).padStart(8, '0')}`}, 'sms',
            ${status}::trusted_status_t, now(), ${status === 'active' ? new Date() : null})
    RETURNING id::text AS id`;
  return row!.id;
};
const sharesOf = async (tx: Tx, meetup: string) =>
  (
    await tx<{ contact: string; expires_at: Date; revoked: boolean }[]>`
      SELECT trusted_contact_id::text AS contact, expires_at, revoked_at IS NOT NULL AS revoked
        FROM meetup_shares WHERE meetup_id = ${meetup}::uuid ORDER BY trusted_contact_id`
  ).map((r) => ({ ...r }));
const sharedMessages = async (tx: Tx, meetup: string) =>
  (
    await tx<{ contact: string; kind: string; channel: string }[]>`
      SELECT trusted_contact_id::text AS contact, kind, channel::text AS channel
        FROM trusted_contact_messages WHERE meetup_id = ${meetup}::uuid AND kind = 'date_shared'
       ORDER BY trusted_contact_id`
  ).map((r) => ({ ...r }));
/** What the public page shows for a raw 32-byte token, through 0142's read. */
const view = async (tx: Tx, token: Buffer) => {
  await tx`SAVEPOINT v`;
  await tx`SELECT set_config('app.user_id', '', true)`;
  await tx.unsafe('SET LOCAL ROLE app_api');
  const rows = await tx`SELECT meetup_title FROM meetup_share_view(sha256(${token})::sha256_hash)`;
  await tx`RESET ROLE`;
  await tx`RELEASE SAVEPOINT v`;
  return rows.length;
};
/** The sender job's mint: a token's hash on the contact's share. */
const mint = async (tx: Tx, meetup: string, contactId: string) => {
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
  await tx`UPDATE meetup_shares SET token_hash = sha256(${token})
            WHERE meetup_id = ${meetup}::uuid AND trusted_contact_id = ${contactId}::uuid`;
  return token;
};

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0172: shares on accept', () => {
  test('rule 16: accepting gives each active contact of the creator one share and one date_shared message; a contact still waiting, or another member’s, none; expiry is the end plus the key', async () => {
    const seen = await withRemoteConfigForTest({ 'share_link.expiry_hours_after': 12 }, () =>
      rolledBack(async (tx) => {
        const w = await world(tx);
        const sister = await contact(tx, w.A, 1, 'active');
        const brother = await contact(tx, w.A, 2, 'active');
        await contact(tx, w.A, 3, 'waiting_opt_in');
        await contact(tx, w.B, 4, 'active');
        const id = String(await date(tx, w, w.A));
        const before = (await sharesOf(tx, id)).length;
        await respond(tx, w.B, id, 'going');
        const m = await meetupRow(tx, id);
        return {
          before,
          m,
          shares: await sharesOf(tx, id),
          messages: await sharedMessages(tx, id),
          expect: [sister, brother].sort(),
        };
      }),
    );
    expect(seen.before).toBe(0);
    expect(seen.shares.map((s) => s.contact)).toEqual(seen.expect);
    for (const s of seen.shares) {
      expect(s.expires_at.getTime() - seen.m.ends_at.getTime()).toBe(12 * HOUR_MS);
      expect(s.revoked).toBe(false);
    }
    expect(seen.messages).toEqual(
      seen.expect.map((c) => ({ contact: c, kind: 'date_shared', channel: 'sms' })),
    );
  });

  test('no share when the creator chose not to share; a new time moves the expiry without new shares or messages', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      await contact(tx, w.A, 1, 'active');
      const quiet = String(await date(tx, w, w.A));
      await tx`UPDATE meetups SET share_with_trusted = false WHERE id = ${quiet}::uuid`;
      await respond(tx, w.B, quiet, 'going');
      const none = (await sharesOf(tx, quiet)).length;
      await cancel(tx, w.A, quiet);
      const id = String(await date(tx, w, w.A));
      await respond(tx, w.B, id, 'going');
      const first = (await sharesOf(tx, id))[0]!;
      await tx`UPDATE meetups SET ends_at = ends_at + interval '2 hours' WHERE id = ${id}::uuid`;
      const moved = (await sharesOf(tx, id))[0]!;
      return {
        none,
        first,
        moved,
        messages: (await sharedMessages(tx, id)).length,
        shares: (await sharesOf(tx, id)).length,
      };
    });
    expect(seen.none).toBe(0);
    expect(seen.moved.expires_at.getTime() - seen.first.expires_at.getTime()).toBe(2 * HOUR_MS);
    expect([seen.shares, seen.messages]).toEqual([1, 1]);
  });

  test('rule 19: no link works before its token is minted; a minted one shows the page; a newer mint kills the older link', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const sister = await contact(tx, w.A, 1, 'active');
      const id = String(await date(tx, w, w.A));
      await respond(tx, w.B, id, 'going');
      const guess = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
      const unminted = await view(tx, guess);
      const first = await mint(tx, id, sister);
      const live = await view(tx, first);
      const second = await mint(tx, id, sister);
      return { unminted, live, old: await view(tx, first), current: await view(tx, second) };
    });
    expect(seen).toEqual({ unminted: 0, live: 1, old: 0, current: 1 });
  });

  test('the trigger function is a definer with a pinned search_path and no grant', async () => {
    const [row] = await owner<{ definer: boolean; config: string[] | null; api: boolean }[]>`
      SELECT p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api
        FROM pg_proc p WHERE p.proname = 'meetup_shares_sync'`;
    expect({ ...row! }).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      api: false,
    });
  });

  test('rule 16 is for dates only: an accepted group event with sharing on makes no share and no message', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      await contact(tx, w.A, 1, 'active');
      const ev = String(await event(tx, w, w.A));
      // A group event is scheduled, never accepted; forced here so only the kind can stop it.
      await tx`UPDATE meetups SET status = 'accepted', share_with_trusted = true WHERE id = ${ev}::uuid`;
      return {
        shares: (await sharesOf(tx, ev)).length,
        messages: (await sharedMessages(tx, ev)).length,
      };
    });
    expect(seen).toEqual({ shares: 0, messages: 0 });
  });
});
