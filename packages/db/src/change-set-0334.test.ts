import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0334_chat_list_closed_at.sql (P-1145, TRX-919): `v_chat_list` filters
// `closed_at IS NULL`, giving exactly the rows the `state <> 'closed'` definition gave (the
// conversations CHECK makes them the same), and the member's read no longer scans
// `uq_conv_live_pair`. The before/after EXPLAIN on the 50,000-member load database is in the PR.
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);
const owner = connect(urls.migration);
const made: string[] = [];
afterAll(async () => {
  if (made.length > 0) await worker`DELETE FROM users WHERE id = ANY(${made}::uuid[])`;
  await Promise.all([api, worker, owner].map((sql) => sql.end()));
});

const MIGRATION = readFileSync(
  new URL('../migrations/0334_chat_list_closed_at.sql', import.meta.url),
  'utf8',
);

/** The definition before 0334 (migration 0071), to compare rows with. */
const BEFORE = `
SELECT cp.user_id, c.id AS conversation_id, c.kind, c.state,
       CASE WHEN c.user_a = cp.user_id THEN c.user_b ELSE c.user_a END AS other_user_id,
       p.nickname AS other_nickname, pm.media_id AS other_main_photo_id,
       c.last_message_at, c.last_message_preview, cp.unread_count, cp.holds_slot, cp.muted_until, cp.read_only_reason
FROM conversation_participants cp
JOIN conversations c ON c.id = cp.conversation_id AND c.state <> 'closed'
LEFT JOIN profiles p ON p.user_id = CASE WHEN c.user_a = cp.user_id THEN c.user_b ELSE c.user_a END
LEFT JOIN profile_media pm ON pm.user_id = p.user_id AND pm.is_main
WHERE cp.hidden_at IS NULL AND cp.archived_at IS NULL`;

class Rollback extends Error {}
const asMember = async <T>(memberId: string, run: (tx: postgres.TransactionSql) => Promise<T>) => {
  let value: T | undefined;
  await api
    .begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
      value = await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return value as T;
};

const newMember = async () => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, is_verified, verified_at)
    VALUES (${`p1145-${randomUUID()}@example.test`}, 'Synthetic', 'ACTIVE', true, now())
    RETURNING id`;
  made.push(row!.id);
  return row!.id;
};

/** A direct-spec conversation between `me` and a new member, in `state`, both participants. */
const conversation = async (
  me: string,
  state: 'request' | 'open' | 'read_only' | 'closed',
  participant: { hidden?: boolean; archived?: boolean } = {},
) => {
  const other = await newMember();
  const [a, b] = me < other ? [me, other] : [other, me];
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b, state, closed_at, last_message_at)
    VALUES ('direct_spec', ${a}::uuid, ${b}::uuid, ${state}::conversation_state_t,
            ${state === 'closed' ? new Date() : null}, now() - interval '1 hour')
    RETURNING id`;
  await owner`
    INSERT INTO conversation_participants (conversation_id, user_id, hidden_at, archived_at)
    VALUES (${row!.id}::uuid, ${me}::uuid, ${participant.hidden ? new Date() : null},
            ${participant.archived ? new Date() : null}),
           (${row!.id}::uuid, ${other}::uuid, NULL, NULL)`;
  return row!.id;
};

describe.skipIf(!ready)(
  '0334 · the chats list reads live conversations as closed_at IS NULL',
  () => {
    test('the view gives exactly the rows the state <> closed definition gave, as the member', async () => {
      const me = await newMember();
      const live = [
        await conversation(me, 'open'),
        await conversation(me, 'request'),
        await conversation(me, 'read_only'),
      ];
      await conversation(me, 'closed');
      await conversation(me, 'open', { hidden: true });
      await conversation(me, 'open', { archived: true });
      const { now, before } = await asMember(me, async (tx) => ({
        now: await tx<
          Record<string, unknown>[]
        >`SELECT * FROM v_chat_list WHERE user_id = ${me}::uuid ORDER BY conversation_id`,
        before: await tx.unsafe(`${BEFORE} AND cp.user_id = $1::uuid ORDER BY 2`, [me]),
      }));
      expect(now.map((r) => String(r.conversation_id)).sort()).toEqual([...live].sort());
      expect(now).toEqual(before);
    });

    test("the member's read does not scan uq_conv_live_pair", async () => {
      const me = await newMember();
      await conversation(me, 'open');
      const plan = await asMember(me, async (tx) =>
        (
          await tx.unsafe(
            `EXPLAIN (FORMAT TEXT) SELECT * FROM v_chat_list WHERE user_id = $1::uuid
             ORDER BY coalesce(last_message_at, 'epoch'::timestamptz) DESC, conversation_id DESC LIMIT 20`,
            [me],
          )
        )
          .map((row) => String((row as Record<string, unknown>)['QUERY PLAN']))
          .join('\n'),
      );
      expect(plan).not.toContain('uq_conv_live_pair');
    });

    test('the view is closed_at IS NULL, security_invoker, and a second run changes nothing', async () => {
      const shape = async () => {
        const [row] = await owner<{ def: string; options: string[] | null; acl: string | null }[]>`
        SELECT pg_get_viewdef('v_chat_list'::regclass, true) AS def, c.reloptions AS options,
               c.relacl::text AS acl
          FROM pg_class c WHERE c.oid = 'v_chat_list'::regclass`;
        return row!;
      };
      await owner.unsafe(MIGRATION);
      const before = await shape();
      await owner.unsafe(MIGRATION);
      const after = await shape();
      expect(after).toEqual(before);
      expect(after.def).toContain('c.closed_at IS NULL');
      expect(after.def).not.toContain("<> 'closed'");
      expect(after.options).toContain('security_invoker=true');
    });
  },
);
