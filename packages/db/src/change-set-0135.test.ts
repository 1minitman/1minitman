import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0135_group_access.sql (MOD-12-DB-followup-group-rls, P-0531; TRX-316;
// GAP-MOD12-15) with roles.sql: row-level security on the Groups tables. What a member reads
// (browsing, invite-only groups, memberships, managers, rule 19's blocked pairs), the only member
// writes (their own reaction, mute and read position), every other write refused, the partitions
// closed to the API roles, and rule 22's admin column grant on group_messages. Each case runs in
// an owner transaction that is rolled back; the member is the API login's role with app.user_id.

const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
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

/** `body` as `role` (with `memberId` set when given): its value, or the error code. */
const as = async <T>(tx: Tx, role: string, memberId: string | null, body: () => Promise<T>) => {
  await tx`SAVEPOINT s`;
  try {
    await tx`SELECT set_config('app.user_id', ${memberId ?? ''}, true)`;
    await tx.unsafe(`SET LOCAL ROLE ${role}`);
    const value = await body();
    await tx`RESET ROLE`;
    await tx`SELECT set_config('app.user_id', '', true)`;
    await tx`RELEASE SAVEPOINT s`;
    return value;
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT s`;
    return (error as { code?: string }).code ?? 'error';
  }
};
const asMember = <T>(tx: Tx, memberId: string, body: () => Promise<T>) =>
  as(tx, 'app_api', memberId, body);

/**
 * The fixture: owner O runs public group G1 (A and B active, P asking to join, B blocked by A, a
 * message from O and one from B), invite-only G2 (I invited, pending) and G3 still in review. X
 * is in nothing.
 */
const world = async (tx: Tx) => {
  const person = async () => {
    n += 1;
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`gra.${run}.${n}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    return row!.id;
  };
  const [O, A, B, P, X, I] = [
    await person(),
    await person(),
    await person(),
    await person(),
    await person(),
    await person(),
  ];
  const group = async (name: string, status: string, joinRule: string) => {
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, status, join_rule, guidelines_accepted_at)
      VALUES (${O}, ${name}, ${status}::group_status_t, ${joinRule}::group_join_rule_t, now())
      RETURNING id::text AS id`;
    await tx`
      INSERT INTO group_members (group_id, user_id, role, status, joined_at)
      VALUES (${row!.id}, ${O}, 'owner', 'active', now())`;
    await tx`INSERT INTO group_rules (group_id, position, text) VALUES (${row!.id}, 1, 'Be kind')`;
    return row!.id;
  };
  const G1 = await group('Synthetic walkers', 'active', 'public');
  const G2 = await group('Synthetic quiet room', 'active', 'invite');
  const G3 = await group('Synthetic new room', 'pending_review', 'public');
  await tx`
    INSERT INTO group_members (group_id, user_id, role, status, joined_at, requested_at) VALUES
      (${G1}, ${A}, 'member', 'active', now(), NULL),
      (${G1}, ${B}, 'member', 'active', now(), NULL),
      (${G1}, ${P}, 'member', 'pending_approval', NULL, now())`;
  await tx`INSERT INTO group_invites (group_id, inviter_id, invitee_id) VALUES (${G2}, ${O}, ${I})`;
  await tx`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${A}, ${B}, 'group')`;
  // created_at as text, passed back as ::text::timestamptz: a JS Date would drop the microseconds
  // the composite key needs (as change-set-0071).
  const [fromO] = await tx<{ id: string; at: string }[]>`
    INSERT INTO group_messages (group_id, sender_id, body) VALUES (${G1}, ${O}, 'Synthetic hello')
    RETURNING id::text AS id, created_at::text AS at`;
  const [fromB] = await tx<{ id: string; at: string }[]>`
    INSERT INTO group_messages (group_id, sender_id, body) VALUES (${G1}, ${B}, 'Synthetic hi')
    RETURNING id::text AS id, created_at::text AS at`;
  await tx`
    INSERT INTO group_message_reactions (group_id, message_id, message_created_at, user_id, emoji)
    VALUES (${G1}, ${fromO!.id}, ${fromO!.at}::text::timestamptz, ${B}, '+1'),
           (${G1}, ${fromO!.id}, ${fromO!.at}::text::timestamptz, ${O}, '+1')`;
  return { O, A, B, P, X, I, G1, G2, G3, fromO: fromO!, fromB: fromB! };
};
type World = Awaited<ReturnType<typeof world>>;

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0135 · row-level security on the Groups tables', () => {
  test('row security is on, without FORCE, on the six tables; the helpers are definers for app_api only', async () => {
    const tables = await owner<{ name: string; rls: boolean; forced: boolean }[]>`
      SELECT relname AS name, relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class
       WHERE relname IN ('groups', 'group_rules', 'group_members', 'group_invites',
                         'group_messages', 'group_message_reactions')
         AND relnamespace = 'public'::regnamespace ORDER BY relname`;
    expect(tables.every((t) => t.rls && !t.forced) && tables.length === 6).toBe(true);
    for (const signature of ['group_member_status(uuid)', 'is_group_manager(uuid)']) {
      const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
        SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
         WHERE oid = ${signature}::regprocedure`;
      const roles = ['app_api', 'app_admin_api', 'app_worker', 'app_readonly', 'public'];
      const rows = await owner<{ role: string; ok: boolean }[]>`
        SELECT r AS role, has_function_privilege(r, ${signature}, 'EXECUTE') AS ok
          FROM unnest(${roles}::text[]) AS r`;
      expect([signature, fn, Object.fromEntries(rows.map((r) => [r.role, r.ok]))]).toEqual([
        signature,
        { definer: true, config: ['search_path=public, pg_temp'] },
        {
          app_api: true,
          app_admin_api: false,
          app_worker: false,
          app_readonly: false,
          public: false,
        },
      ]);
    }
  });

  test('the helpers answer for the calling member only', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const ask = (who: string) =>
        asMember(tx, who, async () => {
          const [row] = await tx<{ status: string | null; manager: boolean }[]>`
            SELECT group_member_status(${w.G1}::uuid)::text AS status,
                   is_group_manager(${w.G1}::uuid) AS manager`;
          return row!;
        });
      return { O: await ask(w.O), A: await ask(w.A), P: await ask(w.P), X: await ask(w.X) };
    });
    expect(seen).toEqual({
      O: { status: 'active', manager: true },
      A: { status: 'active', manager: false },
      P: { status: 'pending_approval', manager: false },
      X: { status: null, manager: false },
    });
  });

  const readAs = (tx: Tx, w: World, who: string) =>
    asMember(tx, who, async () => {
      const name = (id: string) => ({ [w.G1]: 'G1', [w.G2]: 'G2', [w.G3]: 'G3' })[id] ?? 'other';
      const person = (id: string) =>
        ({ [w.O]: 'O', [w.A]: 'A', [w.B]: 'B', [w.P]: 'P', [w.X]: 'X', [w.I]: 'I' })[id] ?? 'other';
      const ids = [w.G1, w.G2, w.G3];
      const groups = await tx<{ id: string }[]>`
        SELECT id::text AS id FROM groups WHERE id = ANY(${ids}::uuid[])`;
      const rules = await tx<{ id: string }[]>`
        SELECT group_id::text AS id FROM group_rules WHERE group_id = ANY(${ids}::uuid[])`;
      const members = await tx<{ id: string }[]>`
        SELECT user_id::text AS id FROM group_members WHERE group_id = ${w.G1}::uuid`;
      const invites = await tx<{ id: string }[]>`
        SELECT invitee_id::text AS id FROM group_invites WHERE group_id = ${w.G2}::uuid`;
      const messages = await tx<{ id: string }[]>`
        SELECT sender_id::text AS id FROM group_messages WHERE group_id = ${w.G1}::uuid`;
      const reactions = await tx<{ id: string }[]>`
        SELECT user_id::text AS id FROM group_message_reactions WHERE group_id = ${w.G1}::uuid`;
      const sorted = (rows: { id: string }[], label: (id: string) => string) =>
        rows.map((r) => label(r.id)).sort();
      return {
        groups: sorted(groups, name),
        rules: sorted(rules, name),
        members: sorted(members, person),
        invites: sorted(invites, person),
        messages: sorted(messages, person),
        reactions: sorted(reactions, person),
      };
    });

  test('reads: browsing, invite-only and review hidden, members and managers, rule 19 blocked pairs', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const out: Record<string, unknown> = {};
      for (const [label, who] of Object.entries({
        O: w.O,
        A: w.A,
        B: w.B,
        P: w.P,
        X: w.X,
        I: w.I,
      })) {
        out[label] = await readAs(tx, w, who);
      }
      return out;
    });
    expect(seen).toEqual({
      // The owner sees all three groups, every membership row of G1 (the request too), the
      // invite, and every message and reaction.
      O: {
        groups: ['G1', 'G2', 'G3'],
        rules: ['G1', 'G2', 'G3'],
        members: ['A', 'B', 'O', 'P'],
        invites: ['I'],
        messages: ['B', 'O'],
        reactions: ['B', 'O'],
      },
      // A blocked B: B's row, message and reaction are hidden from A (rule 19); P's request is not
      // A's to see; G2 is invite-only and G3 is in review.
      A: {
        groups: ['G1'],
        rules: ['G1'],
        members: ['A', 'O'],
        invites: [],
        messages: ['O'],
        reactions: ['O'],
      },
      // The block works both ways.
      B: {
        groups: ['G1'],
        rules: ['G1'],
        members: ['B', 'O'],
        invites: [],
        messages: ['B', 'O'],
        reactions: ['B', 'O'],
      },
      // Asking to join: the group and their own row, no messages yet.
      P: {
        groups: ['G1'],
        rules: ['G1'],
        members: ['P'],
        invites: [],
        messages: [],
        reactions: [],
      },
      X: { groups: ['G1'], rules: ['G1'], members: [], invites: [], messages: [], reactions: [] },
      // The invitee reads the invite-only group they are invited to, and their invite.
      I: {
        groups: ['G1', 'G2'],
        rules: ['G1', 'G2'],
        members: [],
        invites: ['I'],
        messages: [],
        reactions: [],
      },
    });
  });

  test('without a member set the member API reads nothing', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      return as(tx, 'app_api', null, async () => {
        const [row] = await tx<{ g: number; m: number; msg: number }[]>`
          SELECT (SELECT count(*)::int FROM groups WHERE id = ${w.G1}::uuid) AS g,
                 (SELECT count(*)::int FROM group_members WHERE group_id = ${w.G1}::uuid) AS m,
                 (SELECT count(*)::int FROM group_messages WHERE group_id = ${w.G1}::uuid) AS msg`;
        return row!;
      });
    });
    expect(seen).toEqual({ g: 0, m: 0, msg: 0 });
  });

  test('member writes: their own reaction (add, change, remove) on a message they can read; their own mute and read position; nothing else', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const write = (who: string, body: () => Promise<unknown>) =>
        asMember(tx, who, async () => {
          const result = (await body()) as { count?: number };
          return result.count ?? 'ok';
        });
      return {
        reactToO: await write(
          w.A,
          () => tx`
          INSERT INTO group_message_reactions (group_id, message_id, message_created_at, user_id, emoji)
          VALUES (${w.G1}, ${w.fromO.id}, ${w.fromO.at}::text::timestamptz, ${w.A}, '+1')`,
        ),
        reactToBlocked: await write(
          w.A,
          () => tx`
          INSERT INTO group_message_reactions (group_id, message_id, message_created_at, user_id, emoji)
          VALUES (${w.G1}, ${w.fromB.id}, ${w.fromB.at}::text::timestamptz, ${w.A}, '+1')`,
        ),
        reactAsOther: await write(
          w.A,
          () => tx`
          INSERT INTO group_message_reactions (group_id, message_id, message_created_at, user_id, emoji)
          VALUES (${w.G1}, ${w.fromO.id}, ${w.fromO.at}::text::timestamptz, ${w.O}, '+1')`,
        ),
        outsiderReacts: await write(
          w.X,
          () => tx`
          INSERT INTO group_message_reactions (group_id, message_id, message_created_at, user_id, emoji)
          VALUES (${w.G1}, ${w.fromO.id}, ${w.fromO.at}::text::timestamptz, ${w.X}, '+1')`,
        ),
        pendingReacts: await write(
          w.P,
          () => tx`
          INSERT INTO group_message_reactions (group_id, message_id, message_created_at, user_id, emoji)
          VALUES (${w.G1}, ${w.fromO.id}, ${w.fromO.at}::text::timestamptz, ${w.P}, '+1')`,
        ),
        changeOwn: await write(
          w.B,
          () => tx`
          UPDATE group_message_reactions SET emoji = 'ok' WHERE user_id = ${w.B}::uuid`,
        ),
        changeOthers: await write(
          w.B,
          () => tx`
          UPDATE group_message_reactions SET emoji = 'ok' WHERE user_id = ${w.O}::uuid`,
        ),
        moveOwn: await write(
          w.B,
          () => tx`
          UPDATE group_message_reactions SET created_at = now() WHERE user_id = ${w.B}::uuid`,
        ),
        removeOthers: await write(
          w.B,
          () => tx`
          DELETE FROM group_message_reactions WHERE user_id = ${w.O}::uuid`,
        ),
        removeOwn: await write(
          w.B,
          () => tx`
          DELETE FROM group_message_reactions WHERE user_id = ${w.B}::uuid`,
        ),
        muteOwn: await write(
          w.A,
          () => tx`
          UPDATE group_members SET muted = true, last_read_at = now()
           WHERE group_id = ${w.G1}::uuid AND user_id = ${w.A}::uuid`,
        ),
        muteOthers: await write(
          w.A,
          () => tx`
          UPDATE group_members SET muted = true WHERE group_id = ${w.G1}::uuid AND user_id = ${w.O}::uuid`,
        ),
        promoteSelf: await write(
          w.A,
          () => tx`
          UPDATE group_members SET role = 'admin' WHERE group_id = ${w.G1}::uuid AND user_id = ${w.A}::uuid`,
        ),
        clearUnread: await write(
          w.A,
          () => tx`
          UPDATE group_members SET unread_count = 0 WHERE group_id = ${w.G1}::uuid AND user_id = ${w.A}::uuid`,
        ),
        join: await write(
          w.X,
          () => tx`
          INSERT INTO group_members (group_id, user_id, status, joined_at) VALUES (${w.G1}, ${w.X}, 'active', now())`,
        ),
        leave: await write(
          w.A,
          () => tx`
          DELETE FROM group_members WHERE group_id = ${w.G1}::uuid AND user_id = ${w.A}::uuid`,
        ),
        post: await write(
          w.A,
          () => tx`
          INSERT INTO group_messages (group_id, sender_id, body) VALUES (${w.G1}, ${w.A}, 'Synthetic post')`,
        ),
        editMessage: await write(
          w.O,
          () => tx`
          UPDATE group_messages SET body = 'edited' WHERE group_id = ${w.G1}::uuid`,
        ),
        createGroup: await write(
          w.A,
          () => tx`
          INSERT INTO groups (owner_id, name, guidelines_accepted_at) VALUES (${w.A}, 'Synthetic own', now())`,
        ),
        renameGroup: await write(
          w.O,
          () => tx`
          UPDATE groups SET name = 'Synthetic renamed' WHERE id = ${w.G1}::uuid`,
        ),
        addRule: await write(
          w.O,
          () => tx`
          INSERT INTO group_rules (group_id, position, text) VALUES (${w.G1}, 2, 'No selling')`,
        ),
        invite: await write(
          w.O,
          () => tx`
          INSERT INTO group_invites (group_id, inviter_id, invitee_id) VALUES (${w.G1}, ${w.O}, ${w.X})`,
        ),
        answerInvite: await write(
          w.I,
          () => tx`
          UPDATE group_invites SET status = 'accepted' WHERE group_id = ${w.G2}::uuid`,
        ),
      };
    });
    expect(seen).toEqual({
      reactToO: 1,
      // The message of a blocked sender is not one A can read (rule 19).
      reactToBlocked: '42501',
      reactAsOther: '42501',
      outsiderReacts: '42501',
      pendingReacts: '42501',
      changeOwn: 1,
      changeOthers: 0,
      // Only the emoji is the member's to change (column grant).
      moveOwn: '42501',
      removeOthers: 0,
      removeOwn: 1,
      muteOwn: 1,
      muteOthers: 0,
      promoteSelf: '42501',
      // Clearing the unread count goes with the read definer of MOD-12-API-06 (GAP-MOD12-17).
      clearUnread: '42501',
      // Every other write is the MOD-12 definers' (rules 7–18): no member policy allows it.
      join: '42501',
      leave: 0,
      post: '42501',
      editMessage: 0,
      createGroup: '42501',
      renameGroup: 0,
      addRule: '42501',
      invite: '42501',
      answerInvite: 0,
    });
  });

  test("review: deleted groups, answered invites, managers who are no longer active, an admin's reads, deleted messages, a member who left, and the reaction column grants", async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const person = async () => {
        n += 1;
        const [row] = await tx<{ id: string }[]>`
          INSERT INTO users (email, country) VALUES (${`gra.${run}.${n}@example.test`}, 'NG')
          RETURNING id::text AS id`;
        return row!.id;
      };
      const count = (who: string, query: () => Promise<{ n: number }[]>) =>
        asMember(tx, who, async () => (await query())[0]!.n);
      // 1. A deleted public group is not browsable.
      const [gone] = await tx<{ id: string }[]>`
        INSERT INTO groups (owner_id, name, status, join_rule, guidelines_accepted_at, deleted_at)
        VALUES (${w.O}, 'Synthetic gone', 'active', 'public', now(), now()) RETURNING id::text AS id`;
      const deletedRead = await count(
        w.X,
        () =>
          tx<{ n: number }[]>`SELECT count(*)::int AS n FROM groups WHERE id = ${gone!.id}::uuid`,
      );
      // 2. An answered invite grants no read of an invite-only group.
      const declined = await person();
      await tx`
        INSERT INTO group_invites (group_id, inviter_id, invitee_id, status, responded_at)
        VALUES (${w.G2}, ${w.O}, ${declined}, 'declined', now())`;
      const declinedRead = await count(
        declined,
        () => tx<{ n: number }[]>`SELECT count(*)::int AS n FROM groups WHERE id = ${w.G2}::uuid`,
      );
      // 3, 4. An active admin reads the requests and an invite they did not send; once banned, not.
      const admin = await person();
      await tx`
        INSERT INTO group_members (group_id, user_id, role, status, joined_at)
        VALUES (${w.G1}, ${admin}, 'admin', 'active', now())`;
      await tx`INSERT INTO group_invites (group_id, inviter_id, invitee_id) VALUES (${w.G1}, ${w.O}, ${w.X})`;
      const managed = async () => ({
        requests: await count(
          admin,
          () =>
            tx<{ n: number }[]>`SELECT count(*)::int AS n FROM group_members
                               WHERE group_id = ${w.G1}::uuid AND status = 'pending_approval'`,
        ),
        invites: await count(
          admin,
          () =>
            tx<
              { n: number }[]
            >`SELECT count(*)::int AS n FROM group_invites WHERE group_id = ${w.G1}::uuid`,
        ),
      });
      const asAdmin = await managed();
      await tx`UPDATE group_members SET status = 'banned' WHERE group_id = ${w.G1} AND user_id = ${admin}`;
      const asBanned = await managed();
      // 5. A deleted message takes no reaction.
      const [deleted] = await tx<{ id: string; at: string }[]>`
        INSERT INTO group_messages (group_id, sender_id, body, deleted_at, deleted_by)
        VALUES (${w.G1}, ${w.O}, 'Synthetic gone', now(), ${w.O})
        RETURNING id::text AS id, created_at::text AS at`;
      const onDeleted = await asMember(tx, w.A, async () => {
        await tx`
          INSERT INTO group_message_reactions (group_id, message_id, message_created_at, user_id, emoji)
          VALUES (${w.G1}, ${deleted!.id}, ${deleted!.at}::text::timestamptz, ${w.A}, '+1')`;
        return 'ok';
      });
      // 6. A member who left cannot change their old reaction, with or without a WHERE.
      await tx`UPDATE group_members SET status = 'left', left_at = now() WHERE group_id = ${w.G1} AND user_id = ${w.B}`;
      const afterLeaving = await asMember(tx, w.B, async () => {
        const changed =
          await tx`UPDATE group_message_reactions SET emoji = 'ok' WHERE user_id = ${w.B}::uuid`;
        return changed.count;
      });
      // With no WHERE the read policy does not apply: the change policy's active check refuses it.
      const blindAfterLeaving = await asMember(tx, w.B, async () => {
        const changed = await tx`UPDATE group_message_reactions SET emoji = 'ok'`;
        return changed.count;
      });
      return {
        deletedRead,
        declinedRead,
        asAdmin,
        asBanned,
        onDeleted,
        afterLeaving,
        blindAfterLeaving,
      };
    });
    // 7. The member API updates a reaction's emoji only.
    const [pins] = await owner<Record<string, boolean>[]>`
      SELECT has_column_privilege('app_api', 'group_message_reactions', 'emoji', 'UPDATE') AS emoji,
             has_column_privilege('app_api', 'group_message_reactions', 'message_id', 'UPDATE') AS message_id,
             has_column_privilege('app_api', 'group_message_reactions', 'user_id', 'UPDATE') AS user_id,
             has_column_privilege('app_api', 'group_message_reactions', 'group_id', 'UPDATE') AS group_id,
             has_column_privilege('app_api', 'group_message_reactions', 'message_created_at', 'UPDATE') AS message_created_at`;
    expect({ ...seen, pins: { ...pins } }).toEqual({
      deletedRead: 0,
      declinedRead: 0,
      asAdmin: { requests: 1, invites: 1 },
      asBanned: { requests: 0, invites: 0 },
      onDeleted: '42501',
      afterLeaving: 0,
      blindAfterLeaving: '42501',
      pins: {
        emoji: true,
        message_id: false,
        user_id: false,
        group_id: false,
        message_created_at: false,
      },
    });
  });

  test('group_messages partitions are closed to the two API roles; the worker keeps its privileges', async () => {
    const rows = await owner<{ part: string; api: boolean; admin: boolean; worker: boolean }[]>`
      SELECT c.relname AS part,
             has_table_privilege('app_api', c.oid, 'SELECT') AS api,
             has_table_privilege('app_admin_api', c.oid, 'SELECT') AS admin,
             has_table_privilege('app_worker', c.oid, 'SELECT') AS worker
        FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
       WHERE i.inhparent = 'group_messages'::regclass`;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.api || r.admin || !r.worker)).toEqual([]);
  });

  test('rule 22: the admin API reads every group_messages column but the body', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      const read = (columns: string) =>
        as(tx, 'app_admin_api', null, async () => {
          const rows = await tx.unsafe(
            `SELECT ${columns} FROM group_messages WHERE group_id = '${w.G1}'::uuid`,
          );
          return rows.length;
        });
      return {
        body: await read('body'),
        star: await read('*'),
        others: await read(
          'group_id, id, created_at, sender_id, kind, reply_to_id, meetup_id, is_pinned, safety_flags, deleted_at, deleted_by',
        ),
        worker: await as(tx, 'app_worker', null, async () => {
          const rows = await tx`SELECT body FROM group_messages WHERE group_id = ${w.G1}::uuid`;
          return rows.length;
        }),
      };
    });
    expect(seen).toEqual({ body: '42501', star: '42501', others: 2, worker: 2 });
  });
});
