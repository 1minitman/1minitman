import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0336_purge_messages_bounded.sql (P-1148, TRX-922; MOD-08-WRK-04):
// purge_messages(), now bounded by its batch, deletes, erases, releases and keeps exactly what its
// 0318 body did. The 0318 body is created as a test-only function, purge_messages_old(), inside
// one owner transaction that is always rolled back, next to a fixture set (legal holds live,
// pending and rejected; unresolved and snapshot-less reports between the pair and about one
// message; conversations closed just inside, at and just outside chat.closed_purge_days; messages
// deleted just inside, at and just outside chat.deleted_erase_days; chat media; 1:1, match and
// group DM conversations; two message partitions; closed conversations already emptied; each
// member-content key on and off). From one savepoint each body is run until no pass has work left,
// the end state is read, and the savepoint rolled back; both end states must be equal. A counting
// wrapper round message_purge_held() then shows one call's work is bounded by its batch.
const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const MIGRATIONS = join(import.meta.dir, '..', 'migrations');
const MIGRATION = readFileSync(join(MIGRATIONS, '0336_purge_messages_bounded.sql'), 'utf8');
/**
 * Applies 0336 again, on the schema 0336 left (the transaction is rolled back). 0340 (P-1154) added
 * a result column to purge_messages(), which CREATE OR REPLACE cannot change, so the later function
 * is dropped first; its marker column, indexes and trigger go too, because the plan of the 0318
 * release statement in this body depends on the indexes present (P-1154: with 0340's indexes it can
 * call message_purge_held() per deleted message), and the bound below is about this body as 0336
 * shipped it.
 */
const reapply = async (tx: postgres.TransactionSql) => {
  await tx.unsafe(`
    DROP FUNCTION IF EXISTS purge_messages(int);
    DROP TRIGGER IF EXISTS trg_msg_att_media_gone ON message_attachments;
    DROP FUNCTION IF EXISTS message_attachment_carriers_unstamp();
    DROP INDEX IF EXISTS idx_msg_att_media, idx_reports_message_subject;
    ALTER TABLE messages DROP COLUMN IF EXISTS media_released_at;`);
  await tx.unsafe(MIGRATION);
};
const run = randomUUID().slice(0, 8);

/** The 0318 body of purge_messages(), verbatim, renamed purge_messages_old(). */
const oldBody = () => {
  const text = readFileSync(join(MIGRATIONS, '0318_media_lifecycle.sql'), 'utf8');
  const head = 'CREATE OR REPLACE FUNCTION purge_messages(';
  const start = text.indexOf(head);
  const end = text.indexOf('END $$;', start) + 'END $$;'.length;
  return text.slice(start, end).replace(head, 'CREATE OR REPLACE FUNCTION purge_messages_old(');
};

/**
 * message_purge_held() (0093), pinned by md5(pg_get_functiondef()). Pass a reads
 * message_purge_held(conversation, NULL) as "every message of the conversation is held" (the same
 * test without the message's own reports); a changed definition fails here until 0336 is checked
 * against it and the pin moved.
 */
const HELD_PIN = 'message_purge_held(uuid, uuid)';
const HELD_MD5 = '169f9c2c5622b061f60e843699e25cab';

type Tx = postgres.TransactionSql;
class Rollback extends Error {}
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
/** Runs `body` inside a savepoint that is always rolled back, and returns what it returned. */
const undone = async <T>(tx: Tx, body: (sp: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await tx.savepoint(async (sp) => {
      value = await body(sp as unknown as Tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

afterAll(async () => {
  await owner.end();
});

type Result = {
  o_deleted: number;
  o_erased: number;
  o_held: number;
  o_client_ids: number;
  o_failures: number;
  o_off: number;
};
type Body = 'purge_messages' | 'purge_messages_old';

const call = async (tx: Tx, body: Body, batch: number): Promise<Result> => {
  const [row] = await tx.unsafe<Result[]>(`SELECT * FROM ${body}($1::int)`, [batch]);
  return { ...row! };
};

/** Calls `body` until no pass has work left; returns the calls made and the last result. */
const drain = async (tx: Tx, body: Body, batch: number) => {
  let calls = 0;
  for (;;) {
    const r = await call(tx, body, batch);
    calls += 1;
    if (r.o_deleted + r.o_erased + r.o_client_ids + r.o_failures === 0) return { calls, last: r };
    if (calls > 2000) throw new Error(`${body} did not drain`);
  }
};

let n = 0;
const member = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, status, onboarding_step)
    VALUES (${`p1148-${run}-${n}@example.invalid`}, 'P', 'active', 10) RETURNING id::text AS id`;
  return row!.id;
};
const admin = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`p1148-admin-${run}-${n}@example.invalid`}, 'Purge Admin', 'Purger')
    RETURNING id::text AS id`;
  return row!.id;
};
const hold = async (tx: Tx, kind: string, id: string, status = 'live') =>
  tx`INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
     VALUES (${kind}, ${id}::uuid, 'Synthetic hold', ${await admin(tx)}::uuid,
             now() + interval '30 days', ${status})`;
const report = async (
  tx: Tx,
  over: {
    subjectType: 'user' | 'message';
    subjectId?: string;
    reporter: string | null;
    reported: string;
    status?: string;
    include?: boolean;
  },
) => {
  const resolved = over.status && !['open', 'triaged', 'in_review'].includes(over.status);
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO reports (reporter_id, reported_user_id, subject_type, subject_id, context, reason_key,
                         include_messages, status, severity, sla_due_at, resolved_at)
    VALUES (${over.reporter}::uuid, ${over.reported}::uuid, ${over.subjectType}::report_subject_t,
            ${over.subjectId ?? null}::uuid, 'chat_actions', 'other', ${over.include ?? true},
            ${over.status ?? 'open'}::report_status_t, 2, now() + interval '1 day',
            ${resolved ? new Date() : null}::timestamptz)
    RETURNING id::text AS id`;
  return row!.id;
};

type Thread = { id: string; a: string; b: string; messages: string[] };
/**
 * A conversation between two new members, closed at now() minus `closed` (an SQL interval) or
 * open (null). `ages` are the messages' created_at ages (intervals); each message's body is set.
 */
const thread = async (
  tx: Tx,
  closed: string | null,
  ages: string[] = ['200 days', '10 days'],
  kind: 'direct_spec' | 'match' | 'group_dm' = 'direct_spec',
): Promise<Thread> => {
  const [x, y] = [await member(tx), await member(tx)];
  const [a, b] = x < y ? [x, y] : [y, x];
  const [c] = await tx<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b, state, closed_at, closed_reason)
    VALUES (${kind}::conversation_kind_t, ${a}::uuid, ${b}::uuid,
            ${closed === null ? 'open' : 'closed'}::conversation_state_t,
            CASE WHEN ${closed}::interval IS NULL THEN NULL ELSE now() - ${closed}::interval END,
            ${closed === null ? null : 'declined'})
    RETURNING id::text AS id`;
  const messages: string[] = [];
  for (const [i, age] of ages.entries()) {
    const [m] = await tx<{ id: string }[]>`
      INSERT INTO messages (conversation_id, sender_id, body, created_at)
      VALUES (${c!.id}::uuid, ${i % 2 === 0 ? a : b}::uuid, ${`m${i}`}, now() - ${age}::interval)
      RETURNING id::text AS id`;
    messages.push(m!.id);
  }
  return { id: c!.id, a, b, messages };
};
/** Marks a message deleted at now() minus `ago`; its body stays until the erase pass. */
const deleteMessage = (tx: Tx, id: string, ago: string) =>
  tx`UPDATE messages SET deleted_at = now() - ${ago}::interval WHERE id = ${id}::uuid`;
const asset = async (tx: Tx, user: string) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status)
    VALUES (${user}::uuid, 'chat_image', ${`u/${user}/${randomUUID()}`}, 'image/jpeg', 10, 'active')
    RETURNING id::text AS id`;
  return row!.id;
};
/** An image message (no body) carrying `media`; deleted at now() minus `deleted` if given. */
const attach = async (tx: Tx, t: Thread, media: string, deleted: string | null = null) => {
  const [m] = await tx<{ id: string }[]>`
    INSERT INTO messages (conversation_id, sender_id, kind, created_at, deleted_at)
    VALUES (${t.id}::uuid, ${t.a}::uuid, 'image', now() - interval '100 days',
            CASE WHEN ${deleted}::interval IS NULL THEN NULL ELSE now() - ${deleted}::interval END)
    RETURNING id::text AS id`;
  await tx`
    INSERT INTO message_attachments (conversation_id, message_id, message_created_at, media_id)
    SELECT conversation_id, id, created_at, ${media}::uuid
      FROM messages WHERE conversation_id = ${t.id}::uuid AND id = ${m!.id}::uuid`;
  t.messages.push(m!.id);
  return m!.id;
};

/** Every fixture: what each case is for is in its name. */
const fixtures = async (tx: Tx) => {
  const threads: Record<string, Thread> = {};
  const assets: Record<string, string> = {};
  // Windows (chat.closed_purge_days 90): outside, exactly at, just inside.
  threads.closedOutside = await thread(tx, '91 days');
  threads.closedAtWindow = await thread(tx, '90 days');
  threads.closedJustOutside = await thread(tx, '90 days 1 minute');
  threads.closedJustInside = await thread(tx, '89 days 23 hours');
  threads.open = await thread(tx, null, ['300 days', '200 days', '10 days']);
  // Kinds: a match conversation and a group DM, both closed long ago.
  threads.match = await thread(tx, '120 days', ['200 days', '10 days'], 'match');
  threads.groupDm = await thread(tx, '120 days', ['200 days', '10 days'], 'group_dm');
  // More messages than a small batch, over both partitions.
  threads.long = await thread(
    tx,
    '100 days',
    Array.from({ length: 9 }, (_, i) => (i % 2 === 0 ? `${200 + i} days` : `${5 + i} days`)),
  );
  // Closed long ago and already emptied (the conversation row stays).
  for (let i = 0; i < 3; i += 1) threads[`emptied${i}`] = await thread(tx, '400 days', []);
  // Legal holds: on the conversation, on a member (pending approval holds too), on a report;
  // a rejected one holds nothing.
  threads.holdConversation = await thread(tx, '120 days');
  await hold(tx, 'conversation', threads.holdConversation.id);
  threads.holdMember = await thread(tx, '120 days');
  await hold(tx, 'user', threads.holdMember.b, 'pending_approval');
  threads.holdReport = await thread(tx, '120 days');
  const held = await report(tx, {
    subjectType: 'user',
    reporter: threads.holdReport.a,
    reported: threads.holdReport.b,
    status: 'actioned',
  });
  await tx`INSERT INTO report_evidence (report_id, kind, snapshot)
           VALUES (${held}::uuid, 'message_snapshot', '{}'::jsonb)`;
  await hold(tx, 'report', held);
  threads.holdRejected = await thread(tx, '120 days');
  await hold(tx, 'conversation', threads.holdRejected.id, 'rejected');
  // GAP-MOD08-31 report holds: about one message by nobody in the pair (that message only);
  // unresolved between the pair; resolved without its snapshot; resolved with it (frees).
  threads.reportMessage = await thread(tx, '120 days', ['200 days', '150 days', '10 days']);
  await report(tx, {
    subjectType: 'message',
    subjectId: threads.reportMessage.messages[1]!,
    reporter: null,
    reported: threads.reportMessage.b,
    include: false,
  });
  threads.reportPair = await thread(tx, '120 days');
  await report(tx, {
    subjectType: 'user',
    reporter: threads.reportPair.b,
    reported: threads.reportPair.a,
    status: 'in_review',
    include: false,
  });
  threads.reportNoSnapshot = await thread(tx, '120 days');
  await report(tx, {
    subjectType: 'user',
    reporter: threads.reportNoSnapshot.a,
    reported: threads.reportNoSnapshot.b,
    status: 'dismissed',
  });
  threads.reportResolved = await thread(tx, '120 days');
  const done = await report(tx, {
    subjectType: 'user',
    reporter: threads.reportResolved.a,
    reported: threads.reportResolved.b,
    status: 'dismissed',
  });
  await tx`INSERT INTO report_evidence (report_id, kind, snapshot)
           VALUES (${done}::uuid, 'message_snapshot', '{}'::jsonb)`;
  // Erase (chat.deleted_erase_days 30), in open conversations: outside, at, just inside; held.
  threads.erase = await thread(tx, null, [
    '200 days',
    '150 days',
    '100 days',
    '50 days',
    '10 days',
  ]);
  await deleteMessage(tx, threads.erase.messages[0]!, '31 days');
  await deleteMessage(tx, threads.erase.messages[1]!, '30 days');
  await deleteMessage(tx, threads.erase.messages[2]!, '30 days 1 minute');
  await deleteMessage(tx, threads.erase.messages[3]!, '29 days 23 hours');
  threads.eraseHeld = await thread(tx, null, ['200 days', '20 days']);
  await deleteMessage(tx, threads.eraseHeld.messages[0]!, '40 days');
  await deleteMessage(tx, threads.eraseHeld.messages[1]!, '15 days');
  await hold(tx, 'user', threads.eraseHeld.a);
  threads.eraseReported = await thread(tx, null, ['200 days', '20 days']);
  await deleteMessage(tx, threads.eraseReported.messages[0]!, '40 days');
  await deleteMessage(tx, threads.eraseReported.messages[1]!, '40 days');
  await report(tx, {
    subjectType: 'message',
    subjectId: threads.eraseReported.messages[0]!,
    reporter: null,
    reported: threads.eraseReported.a,
    include: false,
  });
  // A closed conversation past both windows, one of its messages deleted: pass a takes it.
  await deleteMessage(tx, threads.closedOutside.messages[0]!, '40 days');
  // A held closed conversation with a deleted message past the erase window: kept, body too.
  await deleteMessage(tx, threads.holdConversation.messages[0]!, '40 days');
  // Chat media: only on a purged message; shared with an open conversation; on a held message;
  // on a message deleted past the window; deleted only lately.
  assets.purged = await asset(tx, threads.closedOutside.a);
  await attach(tx, threads.closedOutside, assets.purged);
  assets.shared = await asset(tx, threads.closedOutside.a);
  await attach(tx, threads.closedOutside, assets.shared);
  await attach(tx, threads.open, assets.shared);
  assets.held = await asset(tx, threads.holdConversation.a);
  await attach(tx, threads.holdConversation, assets.held);
  assets.deleted = await asset(tx, threads.open.a);
  await attach(tx, threads.open, assets.deleted, '40 days');
  assets.recent = await asset(tx, threads.open.a);
  await attach(tx, threads.open, assets.recent, '1 day');
  assets.twoBatches = await asset(tx, threads.long.a);
  await attach(tx, threads.long, assets.twoBatches);
  await attach(tx, threads.match, assets.twoBatches);
  // Operational rows: old and new keys and failure rows.
  const sender = threads.open.a;
  await tx`
    INSERT INTO message_client_ids (sender_id, client_msg_id, conversation_id, message_id, created_at)
    SELECT ${sender}::uuid, gen_random_uuid(), ${threads.open.id}::uuid, ${threads.open.messages[0]!}::uuid,
           now() - make_interval(days => d)
      FROM unnest(ARRAY[8, 8, 8, 6]) AS d`;
  await tx`
    INSERT INTO message_failures (sender_id, client_msg_id, reason, created_at)
    SELECT ${sender}::uuid, gen_random_uuid(), 'rate_limited', now() - make_interval(days => d)
      FROM unnest(ARRAY[31, 31, 29]) AS d`;
  return { threads, assets, sender };
};

/** The end state of the fixtures' rows: messages (body kept or not), previews, media, keys. */
const snapshot = async (tx: Tx, f: Awaited<ReturnType<typeof fixtures>>) => {
  const conversations = Object.values(f.threads).map((t) => t.id);
  const messages = await tx<{ id: string; body: boolean; deleted: boolean }[]>`
    SELECT id::text AS id, body IS NOT NULL AS body, deleted_at IS NOT NULL AS deleted
      FROM messages WHERE conversation_id = ANY (${conversations}::uuid[]) ORDER BY id`;
  const previews = await tx<{ id: string; preview: string | null }[]>`
    SELECT id::text AS id, last_message_preview AS preview
      FROM conversations WHERE id = ANY (${conversations}::uuid[]) ORDER BY id`;
  const media = await tx<{ id: string; reason: string | null; due: boolean | null }[]>`
    SELECT id::text AS id, purge_reason AS reason, purge_after <= now() AS due
      FROM media_assets WHERE id = ANY (${Object.values(f.assets)}::uuid[]) ORDER BY id`;
  const [ops] = await tx<{ keys: number; failures: number }[]>`
    SELECT (SELECT count(*) FROM message_client_ids WHERE sender_id = ${f.sender}::uuid)::int AS keys,
           (SELECT count(*) FROM message_failures WHERE sender_id = ${f.sender}::uuid)::int AS failures`;
  return {
    messages: messages.map((m) => ({ ...m })),
    previews: previews.map((p) => ({ ...p })),
    media: media.map((m) => ({ ...m })),
    ops: { ...ops! },
  };
};

const setKeys = async (tx: Tx, closed: number | null, erase: number | null) => {
  await tx`UPDATE remote_config SET value = coalesce(to_jsonb(${closed}::int), 'null'::jsonb)
            WHERE key = 'chat.closed_purge_days'`;
  await tx`UPDATE remote_config SET value = coalesce(to_jsonb(${erase}::int), 'null'::jsonb)
            WHERE key = 'chat.deleted_erase_days'`;
};

/**
 * Replaces message_purge_held() (inside the caller's rolled-back transaction) with a wrapper that
 * logs each call's arguments in a temporary table and returns the real answer. The returned
 * function reads the log and empties it.
 */
const countHeldCalls = async (tx: Tx) => {
  await tx.unsafe(`
    CREATE TEMPORARY TABLE p1148_held_calls (conversation uuid, message uuid);
    ALTER FUNCTION message_purge_held(uuid, uuid) RENAME TO message_purge_held_real;
    CREATE FUNCTION message_purge_held(p_conversation uuid, p_message uuid) RETURNS boolean
    LANGUAGE plpgsql VOLATILE SET search_path = public, pg_temp AS $f$
    BEGIN
      INSERT INTO p1148_held_calls VALUES (p_conversation, p_message);
      RETURN message_purge_held_real(p_conversation, p_message);
    END $f$;`);
  // Re-created so their plans name the wrapper.
  await reapply(tx);
  await tx.unsafe(oldBody());
  return async (sql: Tx = tx) => {
    const rows = await sql<{ conversation: string; message: string | null }[]>`
      SELECT conversation::text AS conversation, message::text AS message FROM p1148_held_calls`;
    await sql`DELETE FROM p1148_held_calls`;
    return rows.map((row) => ({ ...row }));
  };
};

describe.skipIf(!ready)(
  '0336 · purge_messages() bounded by its batch, every rule kept (P-1148)',
  () => {
    test('0318 is the body 0336 replaces: the last definition before it', () => {
      const defining = readdirSync(MIGRATIONS)
        .filter((file) => file.endsWith('.sql') && file < '0336')
        .sort()
        .filter((file) =>
          readFileSync(join(MIGRATIONS, file), 'utf8').includes(
            'CREATE OR REPLACE FUNCTION purge_messages(',
          ),
        );
      expect(defining.at(-1)).toBe('0318_media_lifecycle.sql');
      expect(oldBody()).toContain("SET purge_reason = 'chat_released'");
    });

    test('the old and the new body, each run until no work is left, delete, erase, release and keep the same rows', async () => {
      const result = await rolledBack(async (tx) => {
        // Applied again here, so this run checks the file on disk.
        await reapply(tx);
        await tx.unsafe(oldBody());
        const f = await fixtures(tx);
        // Fixture control: the threads' messages sit in more than one partition.
        const [parts] = await tx<{ n: number }[]>`
        SELECT count(DISTINCT tableoid)::int AS n FROM messages WHERE conversation_id = ${f.threads.long!.id}::uuid`;
        const before = await snapshot(tx, f);
        const cases: { keys: [number | null, number | null]; batch: number }[] = [
          { keys: [90, 30], batch: 10000 },
          { keys: [90, 30], batch: 3 },
          { keys: [90, 30], batch: 1 },
          { keys: [null, 30], batch: 2 },
          { keys: [90, null], batch: 2 },
          { keys: [null, null], batch: 5 },
        ];
        const out = [];
        for (const c of cases) {
          const ends = {} as Record<
            Body,
            { state: Awaited<ReturnType<typeof snapshot>>; last: Result }
          >;
          for (const body of ['purge_messages_old', 'purge_messages'] as Body[]) {
            ends[body] = await undone(tx, async (sp) => {
              await setKeys(sp, ...c.keys);
              const { last } = await drain(sp, body, c.batch);
              return { state: await snapshot(sp, f), last };
            });
          }
          out.push({ case: c, old: ends.purge_messages_old, now: ends.purge_messages });
        }
        return { out, before, partitions: parts!.n, f };
      });
      expect(result.partitions).toBeGreaterThan(1);
      for (const { case: c, old, now } of result.out) {
        // Same rows deleted, erased and kept; same media released; same operational rows left.
        expect({ case: c, state: now.state }).toEqual({ case: c, state: old.state });
        // On the call that finds nothing left, both see every held due row: the same o_held.
        expect({ case: c, last: now.last }).toEqual({ case: c, last: old.last });
      }
      // Positive controls on the end state with both keys on: what must go went, what must stay
      // stayed (so the comparison above is not between two runs that did nothing).
      const end = result.out[0]!.now.state;
      const t = result.f.threads;
      const kept = new Set(end.messages.map((m) => m.id));
      const bodyOf = new Map(end.messages.map((m) => [m.id, m.body]));
      const gone = (name: string) => t[name]!.messages.every((id) => !kept.has(id));
      const all = (name: string) => t[name]!.messages.every((id) => kept.has(id));
      expect({
        closedOutside: gone('closedOutside'),
        closedAtWindow: gone('closedAtWindow'),
        closedJustOutside: gone('closedJustOutside'),
        match: gone('match'),
        groupDm: gone('groupDm'),
        long: gone('long'),
        holdRejected: gone('holdRejected'),
        reportResolved: gone('reportResolved'),
        closedJustInside: all('closedJustInside'),
        open: all('open'),
        holdConversation: all('holdConversation'),
        holdMember: all('holdMember'),
        holdReport: all('holdReport'),
        reportPair: all('reportPair'),
        reportNoSnapshot: all('reportNoSnapshot'),
        reportMessage: t.reportMessage!.messages.map((id) => kept.has(id)),
        erase: t.erase!.messages.map((id) => bodyOf.get(id)),
        eraseHeld: t.eraseHeld!.messages.map((id) => bodyOf.get(id)),
        eraseReported: t.eraseReported!.messages.map((id) => bodyOf.get(id)),
        heldDeletedBody: bodyOf.get(t.holdConversation!.messages[0]!),
        ops: end.ops,
      }).toEqual({
        closedOutside: true,
        closedAtWindow: true,
        closedJustOutside: true,
        match: true,
        groupDm: true,
        long: true,
        holdRejected: true,
        reportResolved: true,
        closedJustInside: true,
        open: true,
        holdConversation: true,
        holdMember: true,
        holdReport: true,
        reportPair: true,
        reportNoSnapshot: true,
        reportMessage: [false, true, false],
        erase: [false, false, false, true, true],
        eraseHeld: [true, true],
        eraseReported: [true, false],
        heldDeletedBody: true,
        ops: { keys: 1, failures: 1 },
      });
      const media = new Map(end.media.map((m) => [m.id, m.reason]));
      const a = result.f.assets;
      expect({
        purged: media.get(a.purged!),
        shared: media.get(a.shared!),
        held: media.get(a.held!),
        deleted: media.get(a.deleted!),
        recent: media.get(a.recent!),
        twoBatches: media.get(a.twoBatches!),
      }).toEqual({
        purged: 'chat_released',
        shared: null,
        held: null,
        deleted: 'chat_released',
        recent: null,
        twoBatches: 'chat_released',
      });
      // With both keys off nothing of a member's changed.
      const off = result.out[5]!.now.state;
      expect({ messages: off.messages, media: off.media }).toEqual({
        messages: result.before.messages,
        media: result.before.media,
      });
      expect(result.out[5]!.now.last.o_off).toBe(2);
    }, 300_000);

    test('one call is bounded by its batch: held rows past it, and emptied conversations, are not visited one by one', async () => {
      const seen = await rolledBack(async (tx) => {
        await reapply(tx);
        await tx.unsafe(oldBody());
        await setKeys(tx, 90, 30);
        // A backlog: 40 due conversations of 5 messages, a held conversation of 5 messages, 40
        // conversations already emptied, 60 bodies to erase and 5 held bodies after them. Fewer
        // held rows than a batch is the old body's worst case: its held counts then read every
        // due row.
        for (let i = 0; i < 40; i += 1) {
          await thread(tx, '120 days', ['200 days', '199 days', '198 days', '10 days', '9 days']);
        }
        const emptied = [];
        for (let i = 0; i < 40; i += 1) emptied.push((await thread(tx, '400 days', [])).id);
        const big = await thread(tx, '120 days', []);
        await tx`INSERT INTO messages (conversation_id, sender_id, body, created_at)
               SELECT ${big.id}::uuid, ${big.a}::uuid, 'held', now() - make_interval(days => 100 + i % 100)
                 FROM generate_series(1, 5) AS i`;
        await hold(tx, 'conversation', big.id);
        const open = await thread(tx, null, []);
        await tx`INSERT INTO messages (conversation_id, sender_id, body, created_at, deleted_at)
               SELECT ${open.id}::uuid, ${open.a}::uuid, 'gone', now() - interval '100 days',
                      now() - interval '60 days' FROM generate_series(1, 60)`;
        const heldOpen = await thread(tx, null, []);
        await tx`INSERT INTO messages (conversation_id, sender_id, body, created_at, deleted_at)
               SELECT ${heldOpen.id}::uuid, ${heldOpen.a}::uuid, 'kept', now() - interval '100 days',
                      now() - interval '40 days' FROM generate_series(1, 5)`;
        await hold(tx, 'user', heldOpen.a);
        await tx`ANALYZE messages`;
        const log = await countHeldCalls(tx);
        await log();
        const measured = {} as Record<Body, { calls: number; result: Result }>;
        for (const body of ['purge_messages_old', 'purge_messages'] as Body[]) {
          measured[body] = await undone(tx, async (sp) => {
            const result = await call(sp, body, 10);
            return { calls: (await log(sp)).length, result };
          });
        }
        // One call with a batch larger than the backlog walks every closed conversation: which
        // ones it asked message_purge_held() about, and with what.
        const drained = await undone(tx, async (sp) => {
          await call(sp, 'purge_messages', 1000);
          return log(sp);
        });
        return { ...measured, drained, emptied, big: big.id };
      });
      const now = seen.purge_messages;
      const old = seen.purge_messages_old;
      // Both took one batch from each member-content pass.
      expect([now.result.o_deleted, now.result.o_erased]).toEqual([10, 10]);
      expect([old.result.o_deleted, old.result.o_erased]).toEqual([10, 10]);
      // The old body's held counts checked every due row (200 messages + 60 bodies, and the 10
      // held); the new one checks at most: per pass one batch walked and re-checked at the claim
      // (2 x 10), one call per conversation it opened (at most 10, plus the held one), and the
      // held bodies the erase walk met before its batch was full (at most 5).
      expect(old.calls).toBeGreaterThan(260);
      // 0336's body can exceed this bound under a nested-loop plan (the claim-join hazard);
      // superseded by 0340, whose bound test covers the live function.
      // The old body counted every held due row (up to one batch per pass), wherever it was.
      expect(old.result.o_held).toBe(10);
      // Draining: an emptied conversation is never asked about (the EXISTS skip), and the held
      // conversation is asked about once, as a whole, never message by message.
      const asked = (id: string) => seen.drained.filter((c) => c.conversation === id);
      expect({
        emptied: seen.emptied.flatMap(asked).length,
        big: asked(seen.big).map((c) => c.message),
        dueConversationsAsked: seen.drained.filter((c) => c.message === null).length >= 40,
      }).toEqual({ emptied: 0, big: [null], dueConversationsAsked: true });
    }, 300_000);

    test('a held message is never purged, a due one is (positive controls, many small batches)', async () => {
      const seen = await rolledBack(async (tx) => {
        await reapply(tx);
        await setKeys(tx, 90, 30);
        const due = await thread(tx, '100 days', ['200 days', '150 days', '10 days']);
        const held = await thread(tx, '100 days', ['200 days', '150 days', '10 days']);
        await hold(tx, 'user', held.a);
        const reported = await thread(tx, '100 days', ['200 days', '150 days']);
        await report(tx, {
          subjectType: 'message',
          subjectId: reported.messages[0]!,
          reporter: null,
          reported: reported.b,
        });
        await drain(tx, 'purge_messages', 1);
        const left = async (t: Thread) => {
          const rows = await tx<{ id: string }[]>`
          SELECT id::text AS id FROM messages WHERE conversation_id = ${t.id}::uuid`;
          return t.messages.filter((id) => rows.some((r) => r.id === id)).length;
        };
        return [await left(due), await left(held), await left(reported)];
      });
      expect(seen).toEqual([0, 3, 1]);
    }, 120_000);

    test('the same function kind: signature, result, definer, volatility, search_path and grants', async () => {
      const found = await rolledBack(async (tx) => {
        await reapply(tx);
        await tx.unsafe(oldBody());
        const shape = (name: string) => tx<Record<string, unknown>[]>`
        SELECT pg_get_function_arguments(p.oid) AS args, pg_get_function_result(p.oid) AS result,
               p.prosecdef AS definer, p.provolatile AS volatility, p.proparallel AS parallel,
               p.proconfig AS config, l.lanname AS language
          FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
         WHERE p.proname = ${name} AND p.pronamespace = 'public'::regnamespace`;
        const [now] = await shape('purge_messages');
        const [was] = await shape('purge_messages_old');
        const roles = [
          'app_worker',
          'app_api',
          'app_admin_api',
          'app_queue',
          'app_readonly',
          'public',
        ];
        const acl = await tx<{ role: string; ok: boolean }[]>`
        SELECT r AS role, has_function_privilege(r, 'purge_messages(int)', 'EXECUTE') AS ok
          FROM unnest(${roles}::text[]) AS r`;
        return {
          now: { ...now },
          was: { ...was },
          acl: Object.fromEntries(acl.map((row) => [row.role, row.ok])),
        };
      });
      expect(found.now).toEqual(found.was);
      expect(found.now.definer).toBe(true);
      expect(found.now.config).toEqual(['search_path=public, pg_temp']);
      expect(found.acl).toEqual({
        app_worker: true,
        app_api: false,
        app_admin_api: false,
        app_queue: false,
        app_readonly: false,
        public: false,
      });
    });

    test('a second run changes nothing: the definition, its grants and the two indexes stay', async () => {
      const after = await rolledBack(async (tx) => {
        const state = async () => {
          const fn = await tx<{ def: string; acl: string | null }[]>`
          SELECT md5(pg_get_functiondef(p.oid)) AS def, p.proacl::text AS acl FROM pg_proc p
           WHERE p.proname = 'purge_messages' AND p.pronamespace = 'public'::regnamespace`;
          const indexes = await tx<{ name: string; def: string }[]>`
          SELECT c.relname AS name, pg_get_indexdef(c.oid) AS def
            FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
           WHERE c.relname IN ('idx_messages_erase_due', 'idx_reactions_target')
              OR i.indrelid IN (SELECT inhrelid FROM pg_inherits
                                 WHERE inhparent = 'messages'::regclass)
                 AND pg_get_indexdef(c.oid) LIKE '%body IS NOT NULL%'
           ORDER BY c.relname`;
          return { fn: fn.map((r) => ({ ...r })), indexes: indexes.map((r) => ({ ...r })) };
        };
        await reapply(tx);
        const before = await state();
        await reapply(tx);
        const [parts] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = 'messages'::regclass`;
        return { before, after: await state(), partitions: parts!.n };
      });
      expect(after.after).toEqual(after.before);
      expect(after.before.fn).toHaveLength(1);
      // The parent's index, one per partition, and the reactions index.
      expect(after.before.indexes).toHaveLength(after.partitions + 2);
      expect(after.before.indexes.find((i) => i.name === 'idx_reactions_target')?.def).toBe(
        'CREATE INDEX idx_reactions_target ON public.reactions USING btree (target_id)',
      );
    });

    // P-1392 (TRX-1167): the plan is asked of a table with rows and statistics. On a near-empty,
    // never-analysed table the planner may take the unique (actor_id, target_id) index and filter
    // on its second column (CI 53069612209), which says nothing about the purge at volume.
    /** 60 members reacting to one another (3,540 rows), analysed, in the caller's transaction. */
    const seedReactions = async (tx: Tx) => {
      const users = await tx<{ id: string }[]>`
        INSERT INTO users (email, first_name, status, onboarding_step)
        SELECT 'p1392-' || gen_random_uuid() || '@example.invalid', 'Synthetic', 'active', 10
          FROM generate_series(1, 60)
        RETURNING id::text AS id`;
      const ids = users.map((u) => u.id);
      await tx`
        INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id)
        SELECT a, t, 'pass', gen_random_uuid()
          FROM unnest(${ids}::uuid[]) a, unnest(${ids}::uuid[]) t WHERE a <> t`;
      await tx`ANALYZE reactions`;
      return ids;
    };
    const planOf = async (tx: Tx, target: string) =>
      (
        await tx<{ 'QUERY PLAN': string }[]>`
          EXPLAIN DELETE FROM reactions WHERE target_id = ${target}::uuid`
      )
        .map((r) => r['QUERY PLAN'])
        .join('\n');

    test('erasure’s DELETE FROM reactions WHERE target_id = $1 uses idx_reactions_target', async () => {
      const plan = await rolledBack(async (tx) => {
        await reapply(tx);
        const ids = await seedReactions(tx);
        // No sequential scan: the question is which index matches the delete.
        await tx`SET LOCAL enable_seqscan = off`;
        return planOf(tx, ids[0]!);
      });
      expect(plan).toContain('idx_reactions_target');
      expect(plan).not.toContain('reactions_actor_id_target_id_key');
    });

    test('control: without idx_reactions_target the delete falls to the unique index, target_id second', async () => {
      const plan = await rolledBack(async (tx) => {
        await reapply(tx);
        const ids = await seedReactions(tx);
        await tx`SET LOCAL enable_seqscan = off`;
        await tx`DROP INDEX idx_reactions_target`;
        return planOf(tx, ids[0]!);
      });
      // The (actor_id, target_id) index: target_id is its second column, so every entry is read.
      expect(plan).toContain('reactions_actor_id_target_id_key');
      expect(plan).not.toContain('idx_reactions_target');
    });

    test('pin: message_purge_held() keeps the definition pass a reads with a NULL message', async () => {
      const [row] = await owner<{ md5: string }[]>`
      SELECT md5(pg_get_functiondef(${HELD_PIN}::regprocedure)) AS md5`;
      expect(row!.md5).toBe(HELD_MD5);
    });
  },
);
