import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';
import { withRemoteConfigForTest } from './test-fixtures';

// Proves migration 0165_trusted_contacts.sql (MOD-13-API-05, P-0568; TRX-353; rules 13–15) with
// roles.sql: the member's add (one opt-in queued, the cap, no duplicate, never their own number)
// and remove (live shares revoked). Each case runs in an owner transaction that is rolled back;
// every call is the member API's role with app.user_id set to the actor, inside a savepoint, and
// gives its value or its error as "SQLSTATE message".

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
      VALUES (${`tc.${run}.${n}@example.test`}, ${name}, 'NG', ${verified},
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
const _event = (tx: Tx, w: World, actor: string, over: Record<string, unknown> = {}) => {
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
const _respond = (tx: Tx, actor: string, meetup: string, status: string) =>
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
const _cancel = (tx: Tx, actor: string, meetup: string) =>
  as(tx, actor, `SELECT cancel_meetup($1::uuid, $2::uuid, 'Plans changed')::text`, [actor, meetup]);
const _meetupRow = async (tx: Tx, id: string) => {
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

const ADD = `SELECT add_trusted_contact($1::uuid, $2, $3::e164, $4::otp_channel_t, $5)::text`;
const add = (tx: Tx, actor: string, phone: string, channel = 'whatsapp', name = 'Sister') =>
  as(tx, actor, ADD, [actor, name, phone, channel, 'sister']);
const remove = (tx: Tx, actor: string, contact: string, owner_ = actor) =>
  as(tx, actor, 'SELECT remove_trusted_contact($1::uuid, $2::uuid)::text', [owner_, contact]);
/** A call that returned a contact id (a refusal comes back as "SQLSTATE message"). */
const isId = (v: unknown) => /^[0-9a-f-]{36}$/.test(String(v));
const phone = (k: number) => `+23480${String(30000000 + k).padStart(8, '0')}`;

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0165: trusted contacts', () => {
  test('rule 14: an add waits for YES and queues exactly one outbound opt-in on the chosen channel', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = String(await add(tx, w.A, phone(1), 'sms'));
      const [c] = await tx<{ status: string; sent: boolean; channel: string }[]>`
        SELECT status::text AS status, opt_in_sent_at IS NOT NULL AS sent, channel::text AS channel
          FROM trusted_contacts WHERE id = ${id}::uuid`;
      const messages = await tx<
        { direction: string; kind: string; channel: string; status: string }[]
      >`
        SELECT direction, kind, channel::text AS channel, status::text AS status
          FROM trusted_contact_messages WHERE trusted_contact_id = ${id}::uuid`;
      return { c: { ...c! }, messages: messages.map((m) => ({ ...m })) };
    });
    expect(seen).toEqual({
      c: { status: 'waiting_opt_in', sent: true, channel: 'sms' },
      messages: [
        { direction: 'outbound', kind: 'opt_in_request', channel: 'sms', status: 'queued' },
      ],
    });
  });

  test('rule 13: at most trusted_contacts.max live (ceiling 3), no live duplicate, never the member’s own number; a removed contact frees its place and its number', async () => {
    const seen = await withRemoteConfigForTest({ 'trusted_contacts.max': 2 }, () =>
      rolledBack(async (tx) => {
        const w = await world(tx);
        const first = String(await add(tx, w.A, phone(1)));
        const duplicate = await add(tx, w.A, phone(1));
        await add(tx, w.A, phone(2));
        const third = await add(tx, w.A, phone(3));
        await remove(tx, w.A, first);
        const reuse = isId(await add(tx, w.A, phone(1)));
        await tx`INSERT INTO phone_numbers (user_id, e164, country, verified_at)
                 VALUES (${w.B}::uuid, ${phone(9)}, 'NG', now())`;
        const own = await add(tx, w.B, phone(9));
        // Another member may hold the same number as a contact.
        const shared = isId(await add(tx, w.B, phone(1)));
        return { duplicate, third, reuse, own, shared };
      }),
    );
    expect(seen).toEqual({
      duplicate: '55000 duplicate contact',
      third: '55000 contact limit',
      reuse: true,
      own: '22023 own number',
      shared: true,
    });
  });

  test('the ceiling is 3 even when trusted_contacts.max is set higher', async () => {
    const seen = await withRemoteConfigForTest({ 'trusted_contacts.max': 5 }, () =>
      rolledBack(async (tx) => {
        const w = await world(tx);
        for (let k = 1; k <= 3; k += 1) await add(tx, w.A, phone(k));
        return add(tx, w.A, phone(4));
      }),
    );
    expect(seen).toBe('55000 contact limit');
  });

  test('remove: the member’s own contact is removed and its live shares revoked; safe to repeat; another member’s contact is not found', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = String(await add(tx, w.A, phone(1)));
      const m = String(await date(tx, w, w.A));
      await tx`INSERT INTO meetup_shares (meetup_id, user_id, trusted_contact_id, token_hash, expires_at)
               VALUES (${m}::uuid, ${w.A}::uuid, ${id}::uuid, ${Buffer.alloc(32, 7)}, now() + interval '2 days')`;
      const other = await remove(tx, w.B, id);
      const first = await remove(tx, w.A, id);
      const again = await remove(tx, w.A, id);
      const [c] = await tx<{ status: string; removed: boolean }[]>`
        SELECT status::text AS status, removed_at IS NOT NULL AS removed FROM trusted_contacts
         WHERE id = ${id}::uuid`;
      const [s] = await tx<{ revoked: boolean }[]>`
        SELECT revoked_at IS NOT NULL AS revoked FROM meetup_shares WHERE trusted_contact_id = ${id}::uuid`;
      return { other, first, again, c: { ...c! }, revoked: s!.revoked };
    });
    expect(seen).toEqual({
      other: 'P0002 not found',
      first: '',
      again: '',
      c: { status: 'removed', removed: true },
      revoked: true,
    });
  });

  test('the actor guard: a member cannot add or remove for another member', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const id = String(await add(tx, w.A, phone(1)));
      return {
        add: await as(tx, w.B, ADD, [w.A, 'Sister', phone(2), 'sms', null]),
        remove: await remove(tx, w.B, id, w.A),
      };
    });
    expect(seen).toEqual({ add: '42501 actor mismatch', remove: '42501 actor mismatch' });
  });

  test('the two writes are definers with a pinned search_path, run by the member API only', async () => {
    const rows = await owner<
      {
        name: string;
        definer: boolean;
        config: string[] | null;
        api: boolean;
        admin: boolean;
        worker: boolean;
      }[]
    >`
      SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_admin_api', p.oid, 'EXECUTE') AS admin,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker
        FROM pg_proc p WHERE p.proname IN ('add_trusted_contact', 'remove_trusted_contact')
       ORDER BY p.proname`;
    const write = {
      definer: true,
      config: ['search_path=public, pg_temp'],
      api: true,
      admin: false,
      worker: false,
    };
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { name: 'add_trusted_contact', ...write },
      { name: 'remove_trusted_contact', ...write },
    ]);
  });

  test('the channel is SMS or WhatsApp only; a repeated remove keeps the first removed_at', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const voice = await add(tx, w.A, phone(1), 'voice');
      const id = String(await add(tx, w.A, phone(2)));
      await remove(tx, w.A, id);
      const [first] = await tx<{ at: Date }[]>`
        SELECT removed_at AS at FROM trusted_contacts WHERE id = ${id}::uuid`;
      // Later in the same transaction now() would not move: set the first removal in the past.
      await tx`UPDATE trusted_contacts SET removed_at = removed_at - interval '1 hour' WHERE id = ${id}::uuid`;
      await remove(tx, w.A, id);
      const [again] = await tx<{ at: Date }[]>`
        SELECT removed_at AS at FROM trusted_contacts WHERE id = ${id}::uuid`;
      return { voice, kept: again!.at.getTime() === first!.at.getTime() - 3_600_000 };
    });
    expect(seen).toEqual({ voice: '22023 invalid', kept: true });
  });
});
