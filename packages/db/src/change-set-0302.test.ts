import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0302_group_reads_hide_unlisted.sql (P-1031, TRX-807) on a real database: the
// group definers name no member who is hidden, banned, suspended, leaving or deleted. The member
// list leaves them out (the caller's own row stays); messages and pins keep their rows with no
// nickname; invite candidates and invites skip them (`unavailable`). One owner transaction, rolled
// back; fixtures with triggers off (replica), the calls as app_api with app.user_id set.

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

const asMember = async (tx: Tx, member: string, query: string, params: unknown[]) => {
  await tx`SELECT set_config('app.user_id', ${member}, true)`;
  await tx.unsafe('SET LOCAL ROLE app_api');
  const rows = await tx.unsafe(query, params as never[]);
  await tx`RESET ROLE`;
  await tx`SELECT set_config('app.user_id', '', true)`;
  return [...rows] as unknown as Record<string, unknown>[];
};

const PEOPLE = ['plain', 'hidden', 'banned', 'suspended', 'leaving'] as const;
type Who = (typeof PEOPLE)[number] | 'viewer';

const person = async (tx: Tx, who: Who) => {
  n += 1;
  const status =
    who === 'leaving'
      ? 'deletion_pending'
      : who === 'banned' || who === 'suspended'
        ? who
        : 'active';
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, country, status, onboarding_step, deletion_scheduled_for)
    VALUES (${`grp.${run}.${n}@example.test`}, 'Synthetic', 'NG', ${status}::account_status_t, 10,
            ${who === 'leaving' ? tx`now() + interval '30 days'` : null})
    RETURNING id::text AS id`;
  await tx`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, is_hidden,
                          hidden_reason)
    VALUES (${row!.id}, ${`G ${who} ${'abcdefghij'[n % 10]}`}, DATE '1995-01-01', 'man', 'women',
            'long_term', ${who === 'hidden'}, ${who === 'hidden' ? 'member_break' : null})`;
  return row!.id;
};

afterAll(() => owner.end());

describe.skipIf(!ready)('migration 0302: group reads name no one the viewer may not see', () => {
  test("a hidden viewer still sees their own row and their own messages' nickname", async () => {
    const result = await rolledBack(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      const viewer = await person(tx, 'hidden');
      const [group] = await tx<{ id: string }[]>`
        INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
        VALUES (${viewer}, ${`Self ${word}`}, 'active', now()) RETURNING id::text AS id`;
      await tx`INSERT INTO group_members (group_id, user_id, role, status, joined_at)
               VALUES (${group!.id}, ${viewer}, 'owner', 'active', now())`;
      await tx`INSERT INTO group_messages (group_id, sender_id, kind, body, is_pinned)
               VALUES (${group!.id}, ${viewer}, 'text', 'Mine', true)`;
      await tx`SET LOCAL session_replication_role = origin`;
      const members = await asMember(
        tx,
        viewer,
        "SELECT user_id::text AS id FROM list_group_members($1::uuid, $2::uuid, 'active', NULL, NULL, NULL, 51)",
        [viewer, group!.id],
      );
      const messages = await asMember(
        tx,
        viewer,
        'SELECT sender_nickname FROM list_group_messages($1::uuid, $2::uuid, NULL, NULL, 50)',
        [viewer, group!.id],
      );
      const pinned = await asMember(
        tx,
        viewer,
        'SELECT sender_nickname FROM list_group_pinned($1::uuid, $2::uuid)',
        [viewer, group!.id],
      );
      return {
        members: members.map((row) => row.id),
        viewer,
        named: messages[0]?.sender_nickname,
        pinnedNamed: pinned[0]?.sender_nickname,
      };
    });
    expect(result.members).toEqual([result.viewer]);
    expect(result.named).not.toBeNull();
    expect(result.pinnedNamed).not.toBeNull();
  });

  test('members, messages, pins, candidates and invites', async () => {
    const result = await rolledBack(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      const viewer = await person(tx, 'viewer');
      const ids = Object.fromEntries(
        await Promise.all(PEOPLE.map(async (who) => [who, await person(tx, who)] as const)),
      ) as Record<(typeof PEOPLE)[number], string>;
      const [group] = await tx<{ id: string }[]>`
        INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
        VALUES (${viewer}, ${`Listed ${word}`}, 'active', now()) RETURNING id::text AS id`;
      for (const [id, role] of [[viewer, 'owner'], ...PEOPLE.map((w) => [ids[w], 'member'])]) {
        await tx`INSERT INTO group_members (group_id, user_id, role, status, joined_at)
                 VALUES (${group!.id}, ${id!}, ${role!}::group_role_t, 'active', now())`;
      }
      for (const id of [viewer, ...PEOPLE.map((w) => ids[w])]) {
        await tx`INSERT INTO group_messages (group_id, sender_id, kind, body, is_pinned)
                 VALUES (${group!.id}, ${id}, 'text', 'Hello', true)`;
      }
      // A second group to invite to; the viewer is connected to each person by an open chat.
      const [other] = await tx<{ id: string }[]>`
        INSERT INTO groups (owner_id, name, status, guidelines_accepted_at)
        VALUES (${viewer}, ${`Invites ${word}`}, 'active', now()) RETURNING id::text AS id`;
      await tx`INSERT INTO group_members (group_id, user_id, role, status, joined_at)
               VALUES (${other!.id}, ${viewer}, 'owner', 'active', now())`;
      for (const w of PEOPLE) {
        const [low, high] = viewer < ids[w] ? [viewer, ids[w]] : [ids[w], viewer];
        await tx`INSERT INTO conversations (kind, user_a, user_b, state)
                 VALUES ('direct_spec', ${low}, ${high}, 'open')`;
      }
      await tx`SET LOCAL session_replication_role = origin`;

      const name = (id: unknown) =>
        id === viewer ? 'viewer' : (PEOPLE.find((w) => ids[w] === id) ?? String(id));
      const members = await asMember(
        tx,
        viewer,
        "SELECT user_id::text AS id FROM list_group_members($1::uuid, $2::uuid, 'active', NULL, NULL, NULL, 51)",
        [viewer, group!.id],
      );
      const nicknames = async (query: string) =>
        Object.fromEntries(
          (await asMember(tx, viewer, query, [viewer, group!.id])).map((row) => [
            name(row.sender_id),
            row.sender_nickname !== null,
          ]),
        );
      const messages = await nicknames(
        'SELECT sender_id::text AS sender_id, sender_nickname FROM list_group_messages($1::uuid, $2::uuid, NULL, NULL, 50)',
      );
      const pinned = await nicknames(
        'SELECT sender_id::text AS sender_id, sender_nickname FROM list_group_pinned($1::uuid, $2::uuid)',
      );
      const candidates = await asMember(
        tx,
        viewer,
        'SELECT user_id::text AS id FROM list_invite_candidates($1::uuid, NULL, NULL, NULL, 51)',
        [viewer],
      );
      const invites = await asMember(
        tx,
        viewer,
        'SELECT user_id::text AS id, reason FROM send_group_invites($1::uuid, $2::uuid, $3::uuid[])',
        [viewer, other!.id, `{${PEOPLE.map((w) => ids[w]).join(',')}}`],
      );
      return {
        members: members.map((row) => name(row.id)).sort(),
        messages,
        pinned,
        candidates: candidates.map((row) => name(row.id)).sort(),
        invites: Object.fromEntries(invites.map((row) => [name(row.id), row.reason ?? 'invited'])),
      };
    });
    expect(result.members).toEqual(['plain', 'viewer']);
    const named = {
      viewer: true,
      plain: true,
      hidden: false,
      banned: false,
      suspended: false,
      leaving: false,
    };
    expect(result.messages).toEqual(named);
    expect(result.pinned).toEqual(named);
    expect(result.candidates).toEqual(['plain']);
    expect(result.invites).toEqual({
      plain: 'invited',
      hidden: 'unavailable',
      banned: 'unavailable',
      suspended: 'unavailable',
      leaving: 'unavailable',
    });
  });
});
