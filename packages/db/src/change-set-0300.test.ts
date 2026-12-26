import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0300_block_clears_notifications.sql (P-1033, TRX-809) on a real database:
// - notifications.actor_user_id exists, nullable, and goes NULL when the member is deleted;
// - a new block suppresses (never deletes) what still waits about the other member, either way
//   round, and deletes the inbox rows about them; another pair's rows, sent rows and rows with no
//   actor are untouched; repeating the block (no new row) changes nothing more;
// - send_group_invites(): a pending join request answers `already_member` to an owner or admin
//   and `unavailable` to a plain member; N31 names the inviter as its actor.
// Each case runs in an owner transaction that is rolled back; fixtures are written with triggers
// off (replica mode), the calls with them on, as app_api with app.user_id set.

const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
const word = run.replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!);
let n = 0;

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

/** Runs `query` as app_api with app.user_id = `member`; its rows. */
const asMember = async (tx: Tx, member: string, query: string, params: unknown[]) => {
  await tx`SELECT set_config('app.user_id', ${member}, true)`;
  await tx.unsafe('SET LOCAL ROLE app_api');
  const rows = await tx.unsafe(query, params as never[]);
  await tx`RESET ROLE`;
  await tx`SELECT set_config('app.user_id', '', true)`;
  return rows as unknown as Record<string, unknown>[];
};

const person = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, country, status, onboarding_step)
    VALUES (${`bcn.${run}.${n}@example.test`}, 'Synthetic', 'NG', 'active', 10)
    RETURNING id::text AS id`;
  // A visible profile: since 0302 (P-1031) an invite reaches only a member the group reads may name
  // (`member_listed`), so a person without one would be answered `unavailable` for that alone.
  await tx`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
    VALUES (${row!.id}, ${`Bcn ${'abcdefghij'[n % 10]}`}, DATE '1995-01-01', 'man', 'women',
            'long_term')`;
  return row!.id;
};

const notify = async (tx: Tx, to: string, about: string | null, status = 'queued') => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO notifications (user_id, template_code, channel, locale, status, actor_user_id)
    VALUES (${to}, 'N01', 'in_app', 'en', ${status}::delivery_status_t, ${about})
    RETURNING id::text AS id`;
  return row!.id;
};

const inbox = async (tx: Tx, to: string, about: string | null) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO inbox_items (user_id, template_code, deep_link, actor_user_id)
    VALUES (${to}, 'N01', 'D7', ${about}) RETURNING id::text AS id`;
  return row!.id;
};

const block = (tx: Tx, actor: string, target: string) =>
  asMember(
    tx,
    actor,
    `SELECT o_created FROM block_member($1::uuid, $2::uuid, 'chat_actions', 30)`,
    [actor, target],
  );

afterAll(() => owner.end());

describe.skipIf(!ready)('migration 0300: a block clears what waits about the other member', () => {
  test('actor_user_id is a nullable uuid that goes null with its member', async () => {
    const [column] = await owner<{ type: string; nullable: string }[]>`
      SELECT data_type AS type, is_nullable AS nullable FROM information_schema.columns
       WHERE table_name = 'notifications' AND column_name = 'actor_user_id'`;
    expect(column).toEqual({ type: 'uuid', nullable: 'YES' });
    const [rule] = await owner<{ rule: string }[]>`
      SELECT confdeltype::text AS rule FROM pg_constraint
       WHERE conrelid = 'notifications'::regclass AND contype = 'f'
         AND conkey = ARRAY[(SELECT attnum FROM pg_attribute
                              WHERE attrelid = 'notifications'::regclass
                                AND attname = 'actor_user_id')]::smallint[]`;
    expect(rule?.rule).toBe('n'); // ON DELETE SET NULL
  });

  test('both directions suppressed and removed; others untouched; a repeat changes nothing', async () => {
    const result = await rolledBack(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      const [A, B, C] = [await person(tx), await person(tx), await person(tx)];
      const ids = {
        aboutB: await notify(tx, A, B),
        aboutA: await notify(tx, B, A),
        batched: await notify(tx, A, B, 'batched'),
        throttled: await notify(tx, B, A, 'throttled'),
        sent: await notify(tx, A, B, 'sent'),
        otherPair: await notify(tx, A, C),
        noActor: await notify(tx, A, null),
        inboxAboutB: await inbox(tx, A, B),
        inboxAboutA: await inbox(tx, B, A),
        inboxOther: await inbox(tx, A, C),
      };
      await tx`SET LOCAL session_replication_role = origin`;
      const first = await block(tx, A, B);
      const statusOf = async () =>
        Object.fromEntries(
          (
            await tx<{ id: string; status: string; error: string | null }[]>`
              SELECT id::text AS id, status::text AS status, error FROM notifications
               WHERE id IN ${tx([ids.aboutB, ids.aboutA, ids.batched, ids.throttled, ids.sent, ids.otherPair, ids.noActor])}`
          ).map((r) => [r.id, `${r.status}${r.error ? `:${r.error}` : ''}`]),
        );
      const inboxLeft = async () =>
        (
          await tx<{ id: string }[]>`
            SELECT id::text AS id FROM inbox_items
             WHERE id IN ${tx([ids.inboxAboutB, ids.inboxAboutA, ids.inboxOther])}`
        ).map((r) => r.id);
      const after = { status: await statusOf(), inbox: await inboxLeft() };
      // Unblocked meanwhile? No: the same live block again creates no row and clears nothing new.
      await tx`SET LOCAL session_replication_role = replica`;
      const late = await notify(tx, A, B);
      await tx`SET LOCAL session_replication_role = origin`;
      const second = await block(tx, A, B);
      const [lateRow] = await tx<{ status: string }[]>`
        SELECT status::text AS status FROM notifications WHERE id = ${late}`;
      return { ids, first, second, after, late: lateRow!.status };
    });
    const { ids, after } = result;
    expect(result.first).toEqual([{ o_created: true }]);
    expect(after.status).toEqual({
      [ids.aboutB]: 'suppressed:blocked',
      [ids.aboutA]: 'suppressed:blocked',
      [ids.batched]: 'suppressed:blocked',
      [ids.throttled]: 'suppressed:blocked',
      [ids.sent]: 'sent',
      [ids.otherPair]: 'queued',
      [ids.noActor]: 'queued',
    });
    expect(after.inbox).toEqual([ids.inboxOther]);
    expect(result.second).toEqual([{ o_created: false }]);
    expect(result.late).toBe('queued');
  });
});

describe.skipIf(!ready)("migration 0300: a pending join request is the managers' to see", () => {
  test('owner and admin hear already_member, a plain member unavailable; N31 names the inviter', async () => {
    const result = await rolledBack(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      const [owner_, admin, plain, waiting, fresh] = [
        await person(tx),
        await person(tx),
        await person(tx),
        await person(tx),
        await person(tx),
      ];
      const [group] = await tx<{ id: string }[]>`
        INSERT INTO groups (owner_id, name, status, join_rule, guidelines_accepted_at)
        VALUES (${owner_}, ${`Invites ${word}`}, 'active', 'ask', now())
        RETURNING id::text AS id`;
      const member = async (id: string, role: string, status: string) =>
        tx`INSERT INTO group_members (group_id, user_id, role, status, joined_at, requested_at)
           VALUES (${group!.id}, ${id}, ${role}::group_role_t, ${status}::group_member_status_t,
                   ${status === 'active' ? new Date() : null}, now())`;
      await member(owner_, 'owner', 'active');
      await member(admin, 'admin', 'active');
      await member(plain, 'member', 'active');
      await member(waiting, 'member', 'pending_approval');
      // Each inviter is connected to both invitees through an open chat.
      for (const inviter of [owner_, admin, plain]) {
        for (const invitee of [waiting, fresh]) {
          const [low, high] = inviter < invitee ? [inviter, invitee] : [invitee, inviter];
          await tx`INSERT INTO conversations (kind, user_a, user_b, state)
                   VALUES ('direct_spec', ${low}, ${high}, 'open') ON CONFLICT DO NOTHING`;
        }
      }
      await tx`SET LOCAL session_replication_role = origin`;
      const reasonFor = async (inviter: string, invitee: string) => {
        const rows = await asMember(
          tx,
          inviter,
          'SELECT reason FROM send_group_invites($1::uuid, $2::uuid, ARRAY[$3::uuid])',
          [inviter, group!.id, invitee],
        );
        return rows[0]?.reason ?? null;
      };
      const reasons = {
        owner: await reasonFor(owner_, waiting),
        admin: await reasonFor(admin, waiting),
        plain: await reasonFor(plain, waiting),
        invited: await reasonFor(plain, fresh),
      };
      const actors = await tx<{ actor: string | null }[]>`
        SELECT actor_user_id::text AS actor FROM notifications
         WHERE user_id = ${fresh} AND template_code = 'N31'`;
      return { reasons, actors: [...new Set(actors.map((a) => a.actor))], plain };
    });
    expect(result.reasons).toEqual({
      owner: 'already_member',
      admin: 'already_member',
      plain: 'unavailable',
      invited: null,
    });
    expect(result.actors).toEqual([result.plain]);
  });
});
