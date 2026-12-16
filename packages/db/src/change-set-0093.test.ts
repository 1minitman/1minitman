import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0093_messages_purge.sql (MOD-08-WRK-04, P-0457; TRX-268; GAP-MOD08-31): what
// purge_messages() deletes and erases, what message_purge_held() keeps (legal holds on the
// conversation, either member or a report; unresolved reports about the message or between the
// pair; reports still missing their message snapshot), that the two member-content passes are off
// while their keys are not set, and that only app_worker may call it. Every case runs as the owner
// in a transaction rolled back at its end, so the config it sets and the rows it writes never
// reach another suite; counts are read on this case's own rows.
const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}
const run = crypto.randomUUID().slice(0, 8);
let n = 0;

type Tx = postgres.TransactionSql;

const inRollback = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let out: T | undefined;
  try {
    await owner.begin(async (tx) => {
      out = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return out as T;
};

/** Sets a days key as the admin API would: a JSON number, or JSON null for "not set". */
const setDays = (tx: Tx, key: string, days: number | null) =>
  tx`UPDATE remote_config SET value = coalesce(to_jsonb(${days}::int), 'null'::jsonb) WHERE key = ${key}`;

const member = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, status, onboarding_step)
    VALUES (${`purge-${run}-${n}@example.invalid`}, 'P', 'active', 10) RETURNING id::text AS id`;
  return row!.id;
};

/** A closed conversation (closed `daysAgo` days ago) with one message from each member. */
const closedThread = async (tx: Tx, daysAgo: number) => {
  const [x, y] = [await member(tx), await member(tx)];
  const [a, b] = x < y ? [x, y] : [y, x];
  const [c] = await tx<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b, state, closed_at, closed_reason)
    VALUES ('direct_spec', ${a}, ${b}, 'closed', now() - make_interval(days => ${daysAgo}::int), 'declined')
    RETURNING id::text AS id`;
  const msgs = await tx<{ id: string }[]>`
    INSERT INTO messages (conversation_id, sender_id, body, created_at)
    VALUES (${c!.id}, ${a}, 'first', now() - interval '200 days'),
           (${c!.id}, ${b}, 'second', now() - interval '199 days')
    RETURNING id::text AS id`;
  return { conversation: c!.id, a, b, messages: msgs.map((m) => m.id) };
};

const left = async (tx: Tx, conversation: string) => {
  const [row] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM messages WHERE conversation_id = ${conversation}`;
  return row!.n;
};

const admin = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`purge-admin-${run}-${n}@example.invalid`}, 'Purge Admin', 'Purger') RETURNING id::text AS id`;
  return row!.id;
};

const hold = async (tx: Tx, kind: string, id: string, status = 'live') =>
  tx`INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
     VALUES (${kind}, ${id}, 'Synthetic hold', ${await admin(tx)}, now() + interval '30 days', ${status})`;

const report = async (
  tx: Tx,
  over: {
    subjectType: 'user' | 'message';
    subjectId?: string;
    reporter: string;
    reported: string;
    status?: string;
    include?: boolean;
  },
) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO reports (reporter_id, reported_user_id, subject_type, subject_id, context, reason_key,
                         include_messages, status, severity, sla_due_at, resolved_at)
    VALUES (${over.reporter}, ${over.reported}, ${over.subjectType}::report_subject_t, ${over.subjectId ?? null},
            'chat_actions', 'other', ${over.include ?? true}, ${over.status ?? 'open'}::report_status_t, 2,
            now() + interval '1 day',
            ${over.status && !['open', 'triaged', 'in_review'].includes(over.status) ? new Date() : null})
    RETURNING id::text AS id`;
  return row!.id;
};

const purge = async (tx: Tx, batch = 1000) => {
  const [row] = await tx<
    {
      o_deleted: number;
      o_erased: number;
      o_held: number;
      o_client_ids: number;
      o_failures: number;
      o_off: number;
    }[]
  >`SELECT * FROM purge_messages(${batch}::int)`;
  return row!;
};

describe.skipIf(!ready)('migration 0093: the message purge', () => {
  test('the two member-content passes are off while their keys are not set; nothing of a member’s goes', async () => {
    const seen = await inRollback(async (tx) => {
      await setDays(tx, 'chat.closed_purge_days', null);
      await setDays(tx, 'chat.deleted_erase_days', null);
      const t = await closedThread(tx, 400);
      await tx`UPDATE messages SET deleted_at = now() - interval '400 days' WHERE id = ${t.messages[0]!}`;
      const result = await purge(tx);
      const [body] = await tx<
        { body: string | null }[]
      >`SELECT body FROM messages WHERE id = ${t.messages[0]!}`;
      return { off: result.o_off, left: await left(tx, t.conversation), body: body!.body };
    });
    expect(seen).toEqual({ off: 2, left: 2, body: 'first' });
  });

  test('the seeded values (owner, 14 Dec 2026): closed 90 days ago goes, just under stays; deleted 30 days ago is erased, just under stays', async () => {
    const seen = await inRollback(async (tx) => {
      // No setDays: the values as 0093 seeds them.
      const past = await closedThread(tx, 1);
      await tx`UPDATE conversations SET closed_at = now() - interval '90 days' - interval '1 hour'
                WHERE id = ${past.conversation}`;
      const under = await closedThread(tx, 1);
      await tx`UPDATE conversations SET closed_at = now() - interval '90 days' + interval '1 hour'
                WHERE id = ${under.conversation}`;
      const erased = await closedThread(tx, 1);
      await tx`UPDATE messages SET deleted_at = now() - interval '30 days' - interval '1 hour'
                WHERE id = ${erased.messages[0]!}`;
      const kept = await closedThread(tx, 1);
      await tx`UPDATE messages SET deleted_at = now() - interval '30 days' + interval '1 hour'
                WHERE id = ${kept.messages[0]!}`;
      const result = await purge(tx);
      const [bodies] = await tx<{ erased: string | null; kept: string | null }[]>`
        SELECT (SELECT body FROM messages WHERE id = ${erased.messages[0]!}) AS erased,
               (SELECT body FROM messages WHERE id = ${kept.messages[0]!}) AS kept`;
      return {
        off: result.o_off,
        past: await left(tx, past.conversation),
        under: await left(tx, under.conversation),
        bodies: bodies,
      };
    });
    expect(seen).toEqual({ off: 0, past: 0, under: 2, bodies: { erased: null, kept: 'first' } });
  });

  test('the seeded 90 days never override a hold: a held conversation closed long ago keeps its messages', async () => {
    const seen = await inRollback(async (tx) => {
      const t = await closedThread(tx, 400);
      await hold(tx, 'user', t.a);
      await purge(tx);
      return await left(tx, t.conversation);
    });
    expect(seen).toBe(2);
  });

  test('a key holding anything but a number (a JSON string) turns its pass off too', async () => {
    const seen = await inRollback(async (tx) => {
      await tx`UPDATE remote_config SET value = '"90"'::jsonb WHERE key = 'chat.closed_purge_days'`;
      await setDays(tx, 'chat.deleted_erase_days', null);
      const t = await closedThread(tx, 400);
      const result = await purge(tx);
      return { off: result.o_off, left: await left(tx, t.conversation) };
    });
    expect(seen).toEqual({ off: 2, left: 2 });
  });

  test('closed long enough ago: deleted (attachments cascade); closed recently or still open: kept', async () => {
    const seen = await inRollback(async (tx) => {
      await setDays(tx, 'chat.closed_purge_days', 90);
      const old = await closedThread(tx, 91);
      const recent = await closedThread(tx, 10);
      const [x, y] = [await member(tx), await member(tx)];
      const [a, b] = x < y ? [x, y] : [y, x];
      const [open] = await tx<{ id: string }[]>`
        INSERT INTO conversations (kind, user_a, user_b) VALUES ('direct_spec', ${a}, ${b}) RETURNING id::text AS id`;
      await tx`INSERT INTO messages (conversation_id, sender_id, body, created_at)
               VALUES (${open!.id}, ${a}, 'live', now() - interval '300 days')`;
      await purge(tx);
      return [
        await left(tx, old.conversation),
        await left(tx, recent.conversation),
        await left(tx, open!.id),
      ];
    });
    expect(seen).toEqual([0, 2, 1]);
  });

  test('held, and kept: legal holds on the conversation, either member, or a report between the pair', async () => {
    const seen = await inRollback(async (tx) => {
      await setDays(tx, 'chat.closed_purge_days', 30);
      const onConversation = await closedThread(tx, 40);
      await hold(tx, 'conversation', onConversation.conversation);
      const onMember = await closedThread(tx, 40);
      await hold(tx, 'user', onMember.b, 'pending_approval');
      const onReport = await closedThread(tx, 40);
      const r = await report(tx, {
        subjectType: 'user',
        reporter: onReport.a,
        reported: onReport.b,
        status: 'actioned',
      });
      await tx`INSERT INTO report_evidence (report_id, kind, snapshot) VALUES (${r}, 'message_snapshot', '{}'::jsonb)`;
      await hold(tx, 'report', r);
      const released = await closedThread(tx, 40);
      await hold(tx, 'conversation', released.conversation, 'rejected');
      const result = await purge(tx);
      return {
        left: [onConversation, onMember, onReport, released].map((t) => t.conversation),
        counts: await Promise.all(
          [onConversation, onMember, onReport, released].map((t) => left(tx, t.conversation)),
        ),
        held: result.o_held >= 6,
      };
    });
    expect(seen.counts).toEqual([2, 2, 2, 0]);
    expect(seen.held).toBe(true);
  });

  test('reports: unresolved about the message or between the pair (any subject) keep it; resolved with its snapshot frees it, other evidence does not; a report by someone else does not hold', async () => {
    const seen = await inRollback(async (tx) => {
      await setDays(tx, 'chat.closed_purge_days', 30);
      const aboutMessage = await closedThread(tx, 40);
      await report(tx, {
        subjectType: 'message',
        subjectId: aboutMessage.messages[1]!,
        reporter: aboutMessage.a,
        reported: aboutMessage.b,
        status: 'triaged',
        include: false,
      });
      // Filed by nobody in the pair (reporter gone: SET NULL): only the message itself is held.
      const systemReport = await closedThread(tx, 40);
      await tx`INSERT INTO reports (reporter_id, reported_user_id, subject_type, subject_id, context, reason_key,
                                    include_messages, status, severity, sla_due_at)
               VALUES (NULL, ${systemReport.b}, 'message', ${systemReport.messages[1]!}, 'chat_actions', 'other',
                       false, 'open', 2, now() + interval '1 day')`;
      const betweenPair = await closedThread(tx, 40);
      await report(tx, {
        subjectType: 'user',
        reporter: betweenPair.b,
        reported: betweenPair.a,
        status: 'in_review',
        include: false,
      });
      const noSnapshot = await closedThread(tx, 40);
      await report(tx, {
        subjectType: 'user',
        reporter: noSnapshot.a,
        reported: noSnapshot.b,
        status: 'dismissed',
      });
      const resolved = await closedThread(tx, 40);
      const r = await report(tx, {
        subjectType: 'user',
        reporter: resolved.a,
        reported: resolved.b,
        status: 'dismissed',
      });
      await tx`INSERT INTO report_evidence (report_id, kind, snapshot) VALUES (${r}, 'message_snapshot', '{}'::jsonb)`;
      const noMessagesAsked = await closedThread(tx, 40);
      await report(tx, {
        subjectType: 'user',
        reporter: noMessagesAsked.a,
        reported: noMessagesAsked.b,
        status: 'actioned',
        include: false,
      });
      const otherEvidence = await closedThread(tx, 40);
      const o = await report(tx, {
        subjectType: 'user',
        reporter: otherEvidence.a,
        reported: otherEvidence.b,
        status: 'dismissed',
      });
      await tx`INSERT INTO report_evidence (report_id, kind, snapshot) VALUES (${o}, 'screenshot', '{}'::jsonb)`;
      const outsider = await closedThread(tx, 40);
      await report(tx, {
        subjectType: 'user',
        reporter: await member(tx),
        reported: outsider.a,
        status: 'open',
      });
      await purge(tx);
      return await Promise.all(
        [
          aboutMessage,
          systemReport,
          betweenPair,
          noSnapshot,
          otherEvidence,
          resolved,
          noMessagesAsked,
          outsider,
        ].map((t) => left(tx, t.conversation)),
      );
    });
    // A pair member's report about one message keeps the whole thread (any subject between the
    // pair holds); a report about a message by nobody in the pair keeps that message, and its
    // sibling goes.
    expect(seen).toEqual([2, 1, 2, 2, 2, 0, 0, 0]);
  });

  test('erase: a deleted message’s body goes after chat.deleted_erase_days, unless held; a live one never', async () => {
    const seen = await inRollback(async (tx) => {
      await setDays(tx, 'chat.closed_purge_days', null);
      await setDays(tx, 'chat.deleted_erase_days', 30);
      const t = await closedThread(tx, 1);
      await tx`UPDATE messages SET deleted_at = now() - interval '31 days' WHERE id = ${t.messages[0]!}`;
      const held = await closedThread(tx, 1);
      await tx`UPDATE messages SET deleted_at = now() - interval '31 days' WHERE id = ${held.messages[0]!}`;
      await hold(tx, 'user', held.a);
      const recent = await closedThread(tx, 1);
      await tx`UPDATE messages SET deleted_at = now() - interval '5 days' WHERE id = ${recent.messages[0]!}`;
      const result = await purge(tx);
      const bodies = await tx<{ id: string; body: string | null }[]>`
        SELECT id::text AS id, body FROM messages
         WHERE id IN (${t.messages[0]!}, ${t.messages[1]!}, ${held.messages[0]!}, ${recent.messages[0]!})`;
      const by = Object.fromEntries(bodies.map((b) => [b.id, b.body]));
      return {
        erased: result.o_erased >= 1,
        bodies: [
          by[t.messages[0]!],
          by[t.messages[1]!],
          by[held.messages[0]!],
          by[recent.messages[0]!],
        ],
      };
    });
    expect(seen).toEqual({ erased: true, bodies: [null, 'second', 'first', 'first'] });
  });

  test('operational rows: idempotency keys after 7 days, failure rows after 30; newer ones stay', async () => {
    const seen = await inRollback(async (tx) => {
      const t = await closedThread(tx, 1);
      const [oldKey, newKey, oldFail, newFail] = [
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
      ];
      await tx`INSERT INTO message_client_ids (sender_id, client_msg_id, conversation_id, message_id, created_at)
               VALUES (${t.a}, ${oldKey}, ${t.conversation}, ${t.messages[0]!}, now() - interval '8 days'),
                      (${t.a}, ${newKey}, ${t.conversation}, ${t.messages[0]!}, now() - interval '6 days')`;
      await tx`INSERT INTO message_failures (sender_id, client_msg_id, reason, created_at)
               VALUES (${t.a}, ${oldFail}, 'rate_limited', now() - interval '31 days'),
                      (${t.a}, ${newFail}, 'rate_limited', now() - interval '29 days')`;
      await purge(tx);
      const [keys] = await tx<{ old: number; fresh: number }[]>`
        SELECT count(*) FILTER (WHERE client_msg_id = ${oldKey})::int AS old,
               count(*) FILTER (WHERE client_msg_id = ${newKey})::int AS fresh
          FROM message_client_ids WHERE sender_id = ${t.a}`;
      const [fails] = await tx<{ old: number; fresh: number }[]>`
        SELECT count(*) FILTER (WHERE client_msg_id = ${oldFail})::int AS old,
               count(*) FILTER (WHERE client_msg_id = ${newFail})::int AS fresh
          FROM message_failures WHERE sender_id = ${t.a}`;
      return { keys, fails };
    });
    expect(seen).toEqual({ keys: { old: 0, fresh: 1 }, fails: { old: 0, fresh: 1 } });
  });

  test('a conversation the pass deleted from loses its preview, even with a held message left; one untouched keeps it', async () => {
    const seen = await inRollback(async (tx) => {
      await setDays(tx, 'chat.closed_purge_days', 30);
      const emptied = await closedThread(tx, 40);
      // The older message is held (a report about it by nobody in the pair); the last one, which
      // the preview quotes, is purged.
      const partly = await closedThread(tx, 40);
      await tx`INSERT INTO reports (reporter_id, reported_user_id, subject_type, subject_id, context, reason_key,
                                    include_messages, status, severity, sla_due_at)
               VALUES (NULL, ${partly.a}, 'message', ${partly.messages[0]!}, 'chat_actions', 'other',
                       false, 'open', 2, now() + interval '1 day')`;
      const held = await closedThread(tx, 40);
      await hold(tx, 'user', held.a);
      const ids = [emptied.conversation, partly.conversation, held.conversation];
      await tx`UPDATE conversations SET last_message_preview = 'second' WHERE id = ANY (${tx.array(ids)}::uuid[])`;
      await purge(tx);
      const rows = await tx<{ id: string; preview: string | null }[]>`
        SELECT id::text AS id, last_message_preview AS preview FROM conversations
         WHERE id = ANY (${tx.array(ids)}::uuid[])`;
      const by = Object.fromEntries(rows.map((r) => [r.id, r.preview]));
      return {
        previews: ids.map((id) => by[id]),
        partlyLeft: await left(tx, partly.conversation),
      };
    });
    expect(seen).toEqual({ previews: [null, null, 'second'], partlyLeft: 1 });
  });

  test('the operational passes take at most a batch too', async () => {
    const seen = await inRollback(async (tx) => {
      await setDays(tx, 'chat.closed_purge_days', null);
      await setDays(tx, 'chat.deleted_erase_days', null);
      const t = await closedThread(tx, 1);
      for (let i = 0; i < 3; i += 1) {
        await tx`INSERT INTO message_client_ids (sender_id, client_msg_id, conversation_id, message_id, created_at)
                 VALUES (${t.a}, ${crypto.randomUUID()}, ${t.conversation}, ${t.messages[0]!}, now() - interval '8 days')`;
        await tx`INSERT INTO message_failures (sender_id, client_msg_id, reason, created_at)
                 VALUES (${t.a}, ${crypto.randomUUID()}, 'rate_limited', now() - interval '31 days')`;
      }
      const result = await purge(tx, 1);
      return [result.o_client_ids, result.o_failures];
    });
    expect(seen).toEqual([1, 1]);
  });

  test('a batch takes at most its size; the batch is bounded', async () => {
    const seen = await inRollback(async (tx) => {
      await setDays(tx, 'chat.closed_purge_days', 30);
      const threads = [await closedThread(tx, 40), await closedThread(tx, 40)];
      const first = await purge(tx, 1);
      return {
        first: first.o_deleted,
        remaining:
          (await Promise.all(threads.map((t) => left(tx, t.conversation)))).reduce(
            (s, v) => s + v,
            0,
          ) >= 3,
      };
    });
    expect(seen.first).toBe(1);
    await expect(owner`SELECT * FROM purge_messages(0)`).rejects.toMatchObject({ code: '22023' });
    await expect(owner`SELECT * FROM purge_messages(10001)`).rejects.toMatchObject({
      code: '22023',
    });
  });

  test('run as its owner, pinned search_path; only app_worker may execute it', async () => {
    const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
      SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = 'purge_messages(int)'::regprocedure`;
    expect(fn).toEqual({ definer: true, config: ['search_path=public, pg_temp'] });
    const roles = ['app_worker', 'app_api', 'app_admin_api', 'app_queue', 'app_readonly', 'public'];
    const rows = await owner<{ role: string; ok: boolean }[]>`
      SELECT r AS role, has_function_privilege(r, 'purge_messages(int)', 'EXECUTE') AS ok FROM unnest(${roles}::text[]) AS r`;
    expect(Object.fromEntries(rows.map((row) => [row.role, row.ok]))).toEqual({
      app_worker: true,
      app_api: false,
      app_admin_api: false,
      app_queue: false,
      app_readonly: false,
      public: false,
    });
  });

  test("the four keys: group chat, none public; the member-content ones at the owner's 90 and 30 days", async () => {
    const rows = await owner<
      { key: string; value: unknown; is_public: boolean; group_key: string }[]
    >`
      SELECT key, value, is_public, group_key FROM remote_config
       WHERE key IN ('chat.closed_purge_days', 'chat.deleted_erase_days', 'chat.client_ids_retention_days',
                     'chat.failures_retention_days') ORDER BY key`;
    expect([...rows]).toEqual([
      { key: 'chat.client_ids_retention_days', value: 7, is_public: false, group_key: 'chat' },
      { key: 'chat.closed_purge_days', value: 90, is_public: false, group_key: 'chat' },
      { key: 'chat.deleted_erase_days', value: 30, is_public: false, group_key: 'chat' },
      { key: 'chat.failures_retention_days', value: 30, is_public: false, group_key: 'chat' },
    ]);
  });
});
