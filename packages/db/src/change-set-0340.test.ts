import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0340_purge_media_release_marker.sql (P-1154, TRX-928; MOD-08-WRK-04):
// purge_messages() pass b's media release, now walking only the deleted messages not yet checked
// (messages.media_released_at) and at most one batch of them, releases exactly what its 0336 body
// released. The 0336 body is created as a test-only function, purge_messages_old(), inside one
// owner transaction that is always rolled back. From one savepoint each body is run until no pass
// has work left, after each of the same events (a carrier deleted later, a hold lifted, a hold
// placed on a message already checked, a carrier purged by pass a, a conversation deleted, the
// window lengthened and shortened), and the end state read after each; both must be equal at
// every step. The P-1148 fixture set (holds, reports, windows, kinds, partitions) is run too. A
// counting wrapper round message_purge_held() then shows one call's work is bounded by its batch,
// where the 0336 body's release read every deleted message. The timings on 50k members with chat
// media and reports are in the P-1154 entry.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const MIGRATIONS = join(import.meta.dir, '..', 'migrations');
const MIGRATION = readFileSync(join(MIGRATIONS, '0340_purge_media_release_marker.sql'), 'utf8');
const run = randomUUID().slice(0, 8);

afterAll(async () => {
  await owner.end();
});

/** The 0336 body of purge_messages(), verbatim, renamed purge_messages_old(). */
const oldBody = () => {
  const text = readFileSync(join(MIGRATIONS, '0336_purge_messages_bounded.sql'), 'utf8');
  const head = 'CREATE OR REPLACE FUNCTION purge_messages(';
  const start = text.indexOf(head);
  const end = text.indexOf('END $$;', start) + 'END $$;'.length;
  return text.slice(start, end).replace(head, 'CREATE OR REPLACE FUNCTION purge_messages_old(');
};

/** message_purge_held() as 0336 pinned it (change-set-0336.test.ts): 0340 relies on it too. */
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

type Result = {
  o_deleted: number;
  o_erased: number;
  o_held: number;
  o_client_ids: number;
  o_failures: number;
  o_off: number;
  o_media_checked?: number;
};
type Body = 'purge_messages' | 'purge_messages_old';

const call = async (tx: Tx, body: Body, batch: number): Promise<Result> => {
  const [row] = await tx.unsafe<Result[]>(`SELECT * FROM ${body}($1::int)`, [batch]);
  return { ...row! };
};

/** Calls `body` until no pass has work left; returns the calls made. */
const drain = async (tx: Tx, body: Body, batch: number) => {
  let calls = 0;
  for (;;) {
    const r = await call(tx, body, batch);
    calls += 1;
    const work =
      r.o_deleted + r.o_erased + r.o_client_ids + r.o_failures + (r.o_media_checked ?? 0);
    if (work === 0) return calls;
    if (calls > 2000) throw new Error(`${body} did not drain`);
  }
};

let n = 0;
const member = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, status, onboarding_step)
    VALUES (${`p1154-${run}-${n}@example.invalid`}, 'P', 'active', 10) RETURNING id::text AS id`;
  return row!.id;
};
const admin = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`p1154-admin-${run}-${n}@example.invalid`}, 'Purge Admin', 'Purger')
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
const dismiss = (tx: Tx, id: string) =>
  tx`UPDATE reports SET status = 'dismissed', resolved_at = now() WHERE id = ${id}::uuid`;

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

const setKeys = async (tx: Tx, closed: number | null, erase: number | null) => {
  await tx`UPDATE remote_config SET value = coalesce(to_jsonb(${closed}::int), 'null'::jsonb)
            WHERE key = 'chat.closed_purge_days'`;
  await tx`UPDATE remote_config SET value = coalesce(to_jsonb(${erase}::int), 'null'::jsonb)
            WHERE key = 'chat.deleted_erase_days'`;
};

type Fixture = { threads: Record<string, Thread>; assets: Record<string, string> };

/** P-1148's fixture set (change-set-0336.test.ts): what each case is for is in its name. */
const holdsAndWindows = async (tx: Tx, f: Fixture) => {
  const { threads, assets } = f;
  threads.closedOutside = await thread(tx, '91 days');
  threads.closedAtWindow = await thread(tx, '90 days');
  threads.closedJustInside = await thread(tx, '89 days 23 hours');
  threads.open = await thread(tx, null, ['300 days', '200 days', '10 days']);
  threads.match = await thread(tx, '120 days', ['200 days', '10 days'], 'match');
  threads.groupDm = await thread(tx, '120 days', ['200 days', '10 days'], 'group_dm');
  threads.long = await thread(
    tx,
    '100 days',
    Array.from({ length: 9 }, (_, i) => (i % 2 === 0 ? `${200 + i} days` : `${5 + i} days`)),
  );
  threads.holdConversation = await thread(tx, '120 days');
  await hold(tx, 'conversation', threads.holdConversation.id);
  threads.holdMember = await thread(tx, '120 days');
  await hold(tx, 'user', threads.holdMember.b, 'pending_approval');
  threads.holdRejected = await thread(tx, '120 days');
  await hold(tx, 'conversation', threads.holdRejected.id, 'rejected');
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
  await hold(tx, 'user', threads.eraseHeld.a);
  await deleteMessage(tx, threads.closedOutside.messages[0]!, '40 days');
  await deleteMessage(tx, threads.holdConversation.messages[0]!, '40 days');
  // Chat media: only on a purged message; shared with an open conversation; on a held message;
  // on a message deleted past the window, just inside it, and at it; carried in two batches.
  assets.purged = await asset(tx, threads.closedOutside.a);
  await attach(tx, threads.closedOutside, assets.purged);
  assets.shared = await asset(tx, threads.closedOutside.a);
  await attach(tx, threads.closedOutside, assets.shared);
  await attach(tx, threads.open, assets.shared);
  assets.held = await asset(tx, threads.holdConversation.a);
  await attach(tx, threads.holdConversation, assets.held, '40 days');
  assets.heldMember = await asset(tx, threads.eraseHeld.a);
  await attach(tx, threads.eraseHeld, assets.heldMember, '40 days');
  assets.deleted = await asset(tx, threads.open.a);
  await attach(tx, threads.open, assets.deleted, '40 days');
  assets.atWindow = await asset(tx, threads.open.a);
  await attach(tx, threads.open, assets.atWindow, '30 days');
  assets.recent = await asset(tx, threads.open.a);
  await attach(tx, threads.open, assets.recent, '29 days 23 hours');
  assets.twoBatches = await asset(tx, threads.long.a);
  await attach(tx, threads.long, assets.twoBatches);
  await attach(tx, threads.match, assets.twoBatches);
  // One asset on three messages deleted past the window, in three conversations.
  assets.threeDeleted = await asset(tx, threads.erase.a);
  await attach(tx, threads.erase, assets.threeDeleted, '40 days');
  await attach(tx, threads.open, assets.threeDeleted, '50 days');
  await attach(tx, threads.closedJustInside, assets.threeDeleted, '60 days');
};

/**
 * The marker's cases: an asset carried by more than one message, where the carrier that keeps it
 * changes after the first has been checked. Returns the events, applied in turn between drains.
 */
const carriers = async (tx: Tx, f: Fixture) => {
  const { threads, assets } = f;
  const ids: Record<string, string> = {};
  // S1: the other carrier is live, then deleted past the window.
  threads.s1 = await thread(tx, null, []);
  assets.s1 = await asset(tx, threads.s1.a);
  await attach(tx, threads.s1, assets.s1, '40 days');
  ids.s1Live = await attach(tx, threads.s1, assets.s1);
  // S2: the other carrier is held (a report about it), then the report is dismissed.
  threads.s2 = await thread(tx, null, []);
  threads.s2Held = await thread(tx, null, []);
  assets.s2 = await asset(tx, threads.s2.a);
  await attach(tx, threads.s2, assets.s2, '40 days');
  const s2Held = await attach(tx, threads.s2Held, assets.s2, '40 days');
  ids.s2Report = await report(tx, {
    subjectType: 'message',
    subjectId: s2Held,
    reporter: null,
    reported: threads.s2Held.a,
    include: false,
  });
  // S3: a carrier checked while the other was live is held afterwards; the other is deleted;
  // then the hold goes.
  threads.s3 = await thread(tx, null, []);
  threads.s3Other = await thread(tx, null, []);
  assets.s3 = await asset(tx, threads.s3.a);
  ids.s3First = await attach(tx, threads.s3, assets.s3, '40 days');
  ids.s3Live = await attach(tx, threads.s3Other, assets.s3);
  // S4: the other carrier sits in a conversation that is closed later and purged by pass a.
  threads.s4 = await thread(tx, null, []);
  threads.s4Closing = await thread(tx, null, []);
  assets.s4 = await asset(tx, threads.s4.a);
  await attach(tx, threads.s4, assets.s4, '40 days');
  await attach(tx, threads.s4Closing, assets.s4);
  // S5: the other carrier's conversation is deleted (as erasure.run does).
  threads.s5 = await thread(tx, null, []);
  threads.s5Gone = await thread(tx, null, []);
  assets.s5 = await asset(tx, threads.s5.a);
  await attach(tx, threads.s5, assets.s5, '40 days');
  await attach(tx, threads.s5Gone, assets.s5);
  // S6: the window lengthens after a carrier was checked, the other is deleted inside the new
  // window's reach, then the window shortens again.
  threads.s6 = await thread(tx, null, []);
  assets.s6 = await asset(tx, threads.s6.a);
  await attach(tx, threads.s6, assets.s6, '40 days');
  ids.s6Live = await attach(tx, threads.s6, assets.s6);
  // Deleted messages with no media: checked once, never again.
  threads.plain = await thread(tx, null, ['200 days', '150 days', '100 days']);
  for (const id of threads.plain.messages) await deleteMessage(tx, id, '45 days');

  const events: { name: string; apply: (sp: Tx) => Promise<unknown> }[] = [
    {
      name: 'S1 deleted, S2 dismissed, S3 held, S4 closed, S5 gone',
      apply: async (sp) => {
        await deleteMessage(sp, ids.s1Live!, '40 days');
        await dismiss(sp, ids.s2Report!);
        ids.s3Report = await report(sp, {
          subjectType: 'message',
          subjectId: ids.s3First!,
          reporter: null,
          reported: threads.s3!.a,
          include: false,
        });
        await sp`UPDATE conversations SET state = 'closed', closed_at = now() - interval '100 days',
                   closed_reason = 'declined' WHERE id = ${threads.s4Closing!.id}::uuid`;
        await sp`DELETE FROM conversations WHERE id = ${threads.s5Gone!.id}::uuid`;
      },
    },
    { name: 'S3 other deleted', apply: (sp) => deleteMessage(sp, ids.s3Live!, '40 days') },
    { name: 'S3 dismissed', apply: (sp) => dismiss(sp, ids.s3Report!) },
    {
      name: 'S6 window 60, other deleted 70 days ago',
      apply: async (sp) => {
        await setKeys(sp, 90, 60);
        await deleteMessage(sp, ids.s6Live!, '70 days');
      },
    },
    { name: 'S6 window 30', apply: (sp) => setKeys(sp, 90, 30) },
  ];
  return events;
};

/** The end state of the fixtures' rows: messages (body kept or not), media released or not. */
const snapshot = async (tx: Tx, f: Fixture) => {
  const conversations = Object.values(f.threads).map((t) => t.id);
  const messages = await tx<{ id: string; body: boolean }[]>`
    SELECT id::text AS id, body IS NOT NULL AS body
      FROM messages WHERE conversation_id = ANY (${conversations}::uuid[]) ORDER BY id`;
  const media = await tx<{ name: string; reason: string | null; due: boolean | null }[]>`
    SELECT k.name, a.purge_reason AS reason, a.purge_after <= now() AS due
      FROM unnest(${Object.keys(f.assets)}::text[], ${Object.values(f.assets)}::uuid[]) AS k(name, id)
      JOIN media_assets a ON a.id = k.id ORDER BY k.name`;
  return {
    messages: messages.map((m) => ({ ...m })),
    media: Object.fromEntries(media.map((m) => [m.name, m.reason])),
    due: media.every((m) => (m.reason === 'chat_released') === (m.due === true)),
  };
};

/** Deleted messages past the window, not held, whose media is still to check (none, once drained). */
const unchecked = async (tx: Tx, f: Fixture, days: number) => {
  const conversations = Object.values(f.threads).map((t) => t.id);
  const [row] = await tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM messages m
     WHERE m.conversation_id = ANY (${conversations}::uuid[])
       AND m.deleted_at <= now() - make_interval(days => ${days}::int)
       AND m.media_released_at IS NULL AND NOT message_purge_held(m.conversation_id, m.id)`;
  return row!.n;
};

/**
 * Replaces message_purge_held() (inside the caller's rolled-back transaction) with a wrapper that
 * logs each call in a temporary table and returns the real answer. The returned function reads
 * the log's size and empties it.
 */
const countHeldCalls = async (tx: Tx) => {
  await tx.unsafe(`
    CREATE TEMPORARY TABLE p1154_held_calls (conversation uuid, message uuid);
    ALTER FUNCTION message_purge_held(uuid, uuid) RENAME TO message_purge_held_real;
    CREATE FUNCTION message_purge_held(p_conversation uuid, p_message uuid) RETURNS boolean
    LANGUAGE plpgsql VOLATILE SET search_path = public, pg_temp AS $f$
    BEGIN
      INSERT INTO p1154_held_calls VALUES (p_conversation, p_message);
      RETURN message_purge_held_real(p_conversation, p_message);
    END $f$;`);
  // Re-created so their plans name the wrapper.
  await tx.unsafe(MIGRATION);
  await tx.unsafe(oldBody());
  return async (sql: Tx = tx) => {
    const [row] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM p1154_held_calls`;
    await sql`DELETE FROM p1154_held_calls`;
    return row!.n;
  };
};

const planOf = async (tx: Tx, query: string) => {
  // The tables are tiny here, so the planner is told off sequential scans: the point is that each
  // index matches its query (their use at volume is in the P-1154 entry).
  await tx`SET LOCAL enable_seqscan = off`;
  const rows = await tx.unsafe<{ 'QUERY PLAN': string }[]>(`EXPLAIN ${query}`);
  return rows.map((r) => r['QUERY PLAN']).join('\n');
};

describe.skipIf(!ready)('0340 · the media release bounded by a marker (P-1154)', () => {
  test('0336 is the body 0340 replaces: the last definition before it', () => {
    const text = readFileSync(join(MIGRATIONS, '0336_purge_messages_bounded.sql'), 'utf8');
    expect(text).toContain('CREATE OR REPLACE FUNCTION purge_messages(');
    expect(oldBody()).toContain("SET purge_reason = 'chat_released'");
    expect(oldBody()).not.toContain('media_released_at');
  });

  test('the 0336 body and this one, drained after each of the same events, release and keep the same', async () => {
    const result = await rolledBack(async (tx) => {
      await tx.unsafe(MIGRATION);
      await tx.unsafe(oldBody());
      await setKeys(tx, 90, 30);
      const f: Fixture = { threads: {}, assets: {} };
      await holdsAndWindows(tx, f);
      const events = await carriers(tx, f);
      const out = [];
      for (const batch of [10000, 2, 1]) {
        const steps = {} as Record<
          Body,
          { step: string; state: Awaited<ReturnType<typeof snapshot>> }[]
        >;
        let left = 0;
        for (const body of ['purge_messages_old', 'purge_messages'] as Body[]) {
          steps[body] = await undone(tx, async (sp) => {
            const seen = [];
            await drain(sp, body, batch);
            seen.push({ step: 'start', state: await snapshot(sp, f) });
            for (const event of events) {
              await event.apply(sp);
              await drain(sp, body, batch);
              seen.push({ step: event.name, state: await snapshot(sp, f) });
            }
            if (body === 'purge_messages') left = await unchecked(sp, f, 30);
            return seen;
          });
        }
        out.push({ batch, old: steps.purge_messages_old, now: steps.purge_messages, left });
      }
      return out;
    });
    for (const { batch, old, now, left } of result) {
      // The same rows deleted, erased and kept, and the same media released, after every event.
      expect({ batch, steps: now }).toEqual({ batch, steps: old });
      // Drained: every deleted message past the window that is not held has been checked.
      expect({ batch, left }).toEqual({ batch, left: 0 });
      for (const step of now)
        expect({ batch, step: step.step, due: step.state.due }).toEqual({
          batch,
          step: step.step,
          due: true,
        });
    }
    // Positive controls, so the comparison is not between two runs that released nothing.
    const now = result[0]!.now;
    const at = (step: string) => now.find((s) => s.step === step)!.state.media;
    expect(at('start')).toEqual({
      atWindow: 'chat_released',
      deleted: 'chat_released',
      held: null,
      heldMember: null,
      purged: 'chat_released',
      recent: null,
      s1: null,
      s2: null,
      s3: null,
      s4: null,
      s5: null,
      s6: null,
      shared: null,
      threeDeleted: 'chat_released',
      twoBatches: 'chat_released',
    });
    const s = (step: string) => {
      const m = at(step);
      return [m.s1, m.s2, m.s3, m.s4, m.s5, m.s6];
    };
    const R = 'chat_released';
    expect(s('S1 deleted, S2 dismissed, S3 held, S4 closed, S5 gone')).toEqual([
      R,
      R,
      null,
      R,
      R,
      null,
    ]);
    // S3: its other carrier is now deleted too, but the first is held: kept.
    expect(s('S3 other deleted')).toEqual([R, R, null, R, R, null]);
    expect(s('S3 dismissed')).toEqual([R, R, R, R, R, null]);
    // S6: with a 60-day window the carrier deleted 40 days ago keeps it; back to 30, released.
    expect(s('S6 window 60, other deleted 70 days ago')).toEqual([R, R, R, R, R, null]);
    expect(s('S6 window 30')).toEqual([R, R, R, R, R, R]);
  }, 600_000);

  test('one call is bounded by its batch: the release no longer reads every deleted message', async () => {
    const seen = await rolledBack(async (tx) => {
      const log = await countHeldCalls(tx);
      await setKeys(tx, 90, 30);
      // A backlog: 300 deleted messages with no media and no body left to erase (already checked
      // by the 0336 body's walk: it reads them anyway), 20 deleted image messages, 5 held.
      const open = await thread(tx, null, []);
      await tx`INSERT INTO messages (conversation_id, sender_id, body, created_at, deleted_at)
               SELECT ${open.id}::uuid, ${open.a}::uuid, NULL, now() - interval '100 days',
                      now() - interval '60 days' FROM generate_series(1, 300)`;
      for (let i = 0; i < 20; i += 1) await attach(tx, open, await asset(tx, open.a), '40 days');
      const heldOpen = await thread(tx, null, []);
      await tx`INSERT INTO messages (conversation_id, sender_id, body, created_at, deleted_at)
               SELECT ${heldOpen.id}::uuid, ${heldOpen.a}::uuid, NULL, now() - interval '100 days',
                      now() - interval '40 days' FROM generate_series(1, 5)`;
      await hold(tx, 'user', heldOpen.a);
      await tx`ANALYZE messages`;
      await log();
      const result = await call(tx, 'purge_messages', 10);
      const [left] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM messages
         WHERE conversation_id = ${open.id}::uuid AND media_released_at IS NULL`;
      return { purge_messages: { calls: await log(), result, left: left!.n } };
    });
    // The 0336 body's release statement read every deleted message past the window on every call
    // (on the load database, a scan of each message partition); this one: the walk passes the 5 held and takes 10 (15), re-checks the 10 at the claim, and
    // asks about the carriers of what they carry (one each, so at most 10, and 10 more for the
    // unstamp check); the erase walk has nothing (no bodies). Nothing else.
    expect(seen.purge_messages.calls).toBeLessThanOrEqual(15 + 10 + 10 + 10);
    expect(seen.purge_messages.result.o_media_checked).toBe(10);
    // Ten of the 320 checked and stamped; the rest wait for later calls.
    expect(seen.purge_messages.left).toBe(310);
  }, 300_000);

  test('on 0336’s bound fixture with chat media, one call stays within its batch: hold checks and media rows', async () => {
    const seen = await rolledBack(async (tx) => {
      const log = await countHeldCalls(tx);
      await setKeys(tx, 90, 30);
      // 0336's backlog (change-set-0336.test.ts): 40 due conversations of 5 messages, 40 already
      // emptied, a held conversation of 5, 60 bodies to erase and 5 held bodies after them. Added:
      // 20 deleted image messages, each with its own asset, for the media check.
      for (let i = 0; i < 40; i += 1) {
        await thread(tx, '120 days', ['200 days', '199 days', '198 days', '10 days', '9 days']);
      }
      for (let i = 0; i < 40; i += 1) await thread(tx, '400 days', []);
      const big = await thread(tx, '120 days', []);
      await tx`INSERT INTO messages (conversation_id, sender_id, body, created_at)
               SELECT ${big.id}::uuid, ${big.a}::uuid, 'held', now() - make_interval(days => 100 + i % 100)
                 FROM generate_series(1, 5) AS i`;
      await hold(tx, 'conversation', big.id);
      const open = await thread(tx, null, []);
      await tx`INSERT INTO messages (conversation_id, sender_id, body, created_at, deleted_at)
               SELECT ${open.id}::uuid, ${open.a}::uuid, 'gone', now() - interval '100 days',
                      now() - interval '60 days' FROM generate_series(1, 60)`;
      // Their media is checked already (they carry none): what an earlier call would have left.
      await tx`UPDATE messages SET media_released_at = now() WHERE conversation_id = ${open.id}::uuid`;
      const heldOpen = await thread(tx, null, []);
      await tx`INSERT INTO messages (conversation_id, sender_id, body, created_at, deleted_at)
               SELECT ${heldOpen.id}::uuid, ${heldOpen.a}::uuid, 'kept', now() - interval '100 days',
                      now() - interval '40 days' FROM generate_series(1, 5)`;
      await hold(tx, 'user', heldOpen.a);
      const images = await thread(tx, null, []);
      const media: string[] = [];
      for (let i = 0; i < 20; i += 1) {
        const id = await asset(tx, images.a);
        media.push(id);
        await attach(tx, images, id, '70 days');
      }
      await tx`ANALYZE messages`;
      const before = await tx<{ id: string; at: string }[]>`
        SELECT id::text AS id, xmin::text AS at FROM media_assets WHERE id = ANY (${media}::uuid[])`;
      const was = new Map(before.map((r) => [r.id, r.at]));
      // One call, in a savepoint that is rolled back (so a row the call writes gets the
      // savepoint's xmin, not the fixture's, and each measurement starts from the same rows):
      // with the default planner, then with nested loops forced, the plan under which the 0336
      // body re-ran its hold checks per message row.
      const measure = (forced: boolean) =>
        undone(tx, async (sp) => {
          if (forced) await sp`SET LOCAL enable_hashjoin = off`;
          if (forced) await sp`SET LOCAL enable_mergejoin = off`;
          await log(sp);
          const result = await call(sp, 'purge_messages', 10);
          const calls = await log(sp);
          const after = await sp<{ id: string; at: string; reason: string | null }[]>`
            SELECT id::text AS id, xmin::text AS at, purge_reason AS reason
              FROM media_assets WHERE id = ANY (${media}::uuid[])`;
          return {
            result,
            calls,
            touched: after.filter((r) => was.get(r.id) !== r.at).length,
            released: after.filter((r) => r.reason === 'chat_released').length,
          };
        });
      return { plain: await measure(false), nested: await measure(true) };
    });
    // 0336's bound for passes a and b's erase (2 x 10 walked and re-checked, 10 + 1 conversations
    // opened, 2 x 10 more, 5 held bodies), plus the media check: its walk (10 taken, and the 5 held
    // deleted messages it may pass), the re-check at the claim (10), one carrier check per asset
    // carried (10) and at most one more per carrier for the unstamp check (10).
    const bound = 2 * 10 + (10 + 1) + 2 * 10 + 5 + (10 + 5) + 10 + 10 + 10;
    for (const [plan, m] of Object.entries(seen)) {
      expect({
        plan,
        // Both member-content passes and the media check each took one batch.
        batches: [m.result.o_deleted, m.result.o_erased, m.result.o_media_checked],
        // The hold checks (the count is shown when over the bound).
        calls: m.calls <= bound ? 'within' : m.calls,
        // Media rows written: one batch, all released (none is carried by anything else).
        touched: m.touched,
        released: m.released,
      }).toEqual({ plan, batches: [10, 10, 10], calls: 'within', touched: 10, released: 10 });
    }
  }, 300_000);

  test('the claim-join guard: every hold check before a join runs in a MATERIALIZED CTE', async () => {
    const [row] = await owner<{ def: string }[]>`
      SELECT pg_get_functiondef(p.oid) AS def FROM pg_proc p
       WHERE p.proname = 'purge_messages' AND p.pronamespace = 'public'::regnamespace`;
    const count = (needle: string) => row!.def.split(needle).length - 1;
    // Not a plan check (no setting forces the bad plan): the definition must keep the fence. Without
    // it the planner may re-run message_purge_held() per message row (the claim-join hazard, P-1154:
    // 842 and 862 hold checks for a batch of 10).
    expect({
      claimJoinHazardGuard: {
        picked: count('picked AS MATERIALIZED ('),
        carriers: count('carriers AS MATERIALIZED ('),
        kept: count('kept AS MATERIALIZED ('),
        notMaterialized: count('NOT MATERIALIZED'),
      },
    }).toEqual({ claimJoinHazardGuard: { picked: 3, carriers: 2, kept: 1, notMaterialized: 0 } });
  });

  test('a carrier that goes unstamps the other carriers of an asset not yet released, and no other', async () => {
    const seen = await rolledBack(async (tx) => {
      const t = await thread(tx, null, []);
      const [kept, released] = [await asset(tx, t.a), await asset(tx, t.a)];
      const k1 = await attach(tx, t, kept, '40 days');
      const k2 = await attach(tx, t, kept, '40 days');
      const r1 = await attach(tx, t, released, '40 days');
      const r2 = await attach(tx, t, released, '40 days');
      const plain = (await thread(tx, null, ['10 days'])).messages[0]!;
      await deleteMessage(tx, plain, '40 days');
      await tx`UPDATE messages SET media_released_at = now()
                WHERE id = ANY (${[k1, k2, r1, r2, plain]}::uuid[])`;
      await tx`UPDATE media_assets SET purge_reason = 'chat_released', purge_after = now()
                WHERE id = ${released}::uuid`;
      await tx`DELETE FROM messages WHERE id = ANY (${[k2, r2]}::uuid[])`;
      const rows = await tx<{ id: string; stamped: boolean }[]>`
        SELECT id::text AS id, media_released_at IS NOT NULL AS stamped FROM messages
         WHERE id = ANY (${[k1, r1, plain]}::uuid[])`;
      const stamped = new Map(rows.map((r) => [r.id, r.stamped]));
      return { k1: stamped.get(k1), r1: stamped.get(r1), plain: stamped.get(plain) };
    });
    expect(seen).toEqual({ k1: false, r1: true, plain: true });
  });

  test('the backfill stamps deleted messages with no media; one with media and a live one wait', async () => {
    const seen = await rolledBack(async (tx) => {
      const t = await thread(tx, null, ['10 days', '9 days']);
      await deleteMessage(tx, t.messages[0]!, '40 days');
      const image = await attach(tx, t, await asset(tx, t.a), '40 days');
      await tx`UPDATE messages SET media_released_at = NULL WHERE conversation_id = ${t.id}::uuid`;
      await tx.unsafe(MIGRATION);
      const rows = await tx<{ id: string; stamped: boolean }[]>`
        SELECT id::text AS id, media_released_at IS NOT NULL AS stamped FROM messages
         WHERE conversation_id = ${t.id}::uuid`;
      const stamped = new Map(rows.map((r) => [r.id, r.stamped]));
      return [stamped.get(t.messages[0]!), stamped.get(t.messages[1]!), stamped.get(image)];
    });
    expect(seen).toEqual([true, false, false]);
  });

  test('the column, the three indexes and the trigger, exactly', async () => {
    const seen = await rolledBack(async (tx) => {
      const [column] = await tx<{ type: string; nullable: string; fallback: string | null }[]>`
        SELECT data_type AS type, is_nullable AS nullable, column_default AS fallback
          FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'messages' AND column_name = 'media_released_at'`;
      const indexes = await tx<{ name: string; def: string }[]>`
        SELECT c.relname AS name, pg_get_indexdef(c.oid) AS def FROM pg_class c
         WHERE c.relname IN ('idx_messages_media_pending', 'idx_msg_att_media',
                             'idx_reports_message_subject') ORDER BY c.relname`;
      const [parts] = await tx<{ n: number; covered: number }[]>`
        SELECT count(*)::int AS n,
               count(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM pg_index i WHERE i.indrelid = p.inhrelid
                    AND pg_get_indexdef(i.indexrelid) LIKE '%media_released_at IS NULL%'))::int AS covered
          FROM pg_inherits p WHERE p.inhparent = 'messages'::regclass`;
      const [trigger] = await tx<{ def: string }[]>`
        SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger
         WHERE tgname = 'trg_msg_att_media_gone' AND tgrelid = 'message_attachments'::regclass`;
      return {
        column: { ...column! },
        indexes: indexes.map((r) => ({ ...r })),
        parts: { ...parts! },
        trigger: trigger!.def,
      };
    });
    expect(seen.column).toEqual({
      type: 'timestamp with time zone',
      nullable: 'YES',
      fallback: null,
    });
    expect(seen.indexes).toEqual([
      {
        name: 'idx_messages_media_pending',
        def: 'CREATE INDEX idx_messages_media_pending ON ONLY public.messages USING btree (deleted_at) WHERE ((deleted_at IS NOT NULL) AND (media_released_at IS NULL))',
      },
      {
        name: 'idx_msg_att_media',
        def: 'CREATE INDEX idx_msg_att_media ON public.message_attachments USING btree (media_id)',
      },
      {
        name: 'idx_reports_message_subject',
        def: "CREATE INDEX idx_reports_message_subject ON public.reports USING btree (subject_id) WHERE (subject_type = 'message'::report_subject_t)",
      },
    ]);
    // Every message partition has it.
    expect(seen.parts.covered).toBe(seen.parts.n);
    expect(seen.parts.n).toBeGreaterThan(1);
    expect(seen.trigger).toBe(
      'CREATE TRIGGER trg_msg_att_media_gone AFTER DELETE ON public.message_attachments REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION message_attachment_carriers_unstamp()',
    );
  });

  test('the function kinds: result, definer, search_path and grants', async () => {
    const seen = await rolledBack(async (tx) => {
      const shape = async (sig: string) => {
        const [row] = await tx<Record<string, unknown>[]>`
          SELECT pg_get_function_result(p.oid) AS result, p.prosecdef AS definer,
                 p.provolatile AS volatility, p.proconfig AS config
            FROM pg_proc p WHERE p.oid = ${sig}::regprocedure`;
        return { ...row! };
      };
      const roles = [
        'app_worker',
        'app_api',
        'app_admin_api',
        'app_queue',
        'app_readonly',
        'public',
      ];
      const acl = async (sig: string) =>
        Object.fromEntries(
          (
            await tx<{ role: string; ok: boolean }[]>`
              SELECT r AS role, has_function_privilege(r, ${sig}, 'EXECUTE') AS ok
                FROM unnest(${roles}::text[]) AS r`
          ).map((row) => [row.role, row.ok]),
        );
      return {
        purge: await shape('purge_messages(int)'),
        purgeAcl: await acl('purge_messages(int)'),
        unstamp: await shape('message_attachment_carriers_unstamp()'),
        unstampAcl: await acl('message_attachment_carriers_unstamp()'),
      };
    });
    expect(seen.purge).toEqual({
      result:
        'TABLE(o_deleted integer, o_erased integer, o_held integer, o_client_ids integer, o_failures integer, o_off integer, o_media_checked integer)',
      definer: true,
      volatility: 'v',
      config: ['search_path=public, pg_temp'],
    });
    expect(seen.purgeAcl).toEqual({
      app_worker: true,
      app_api: false,
      app_admin_api: false,
      app_queue: false,
      app_readonly: false,
      public: false,
    });
    expect(seen.unstamp).toEqual({
      result: 'trigger',
      definer: true,
      volatility: 'v',
      config: ['search_path=public, pg_temp'],
    });
    expect(Object.values(seen.unstampAcl).every((ok) => !ok)).toBe(true);
  });

  test('DROP and CREATE keep the grants, definer settings and comment of the 0336 function', async () => {
    const seen = await rolledBack(async (tx) => {
      const roles = [
        'app_worker',
        'app_api',
        'app_admin_api',
        'app_queue',
        'app_readonly',
        'public',
      ];
      const state = async () => {
        // By name, not a regprocedure literal: a prepared statement would keep the dropped
        // function's oid.
        const [fn] = await tx<
          { acl: string | null; definer: boolean; config: string[]; text: string | null }[]
        >`
          SELECT p.proacl::text AS acl, p.prosecdef AS definer, p.proconfig AS config,
                 obj_description(p.oid, 'pg_proc') AS text
            FROM pg_proc p
           WHERE p.proname = 'purge_messages' AND p.pronamespace = 'public'::regnamespace`;
        const { text, ...settings } = fn!;
        const acl = await tx<{ role: string; ok: boolean }[]>`
          SELECT r AS role, has_function_privilege(r, 'purge_messages(int)', 'EXECUTE') AS ok
            FROM unnest(${roles}::text[]) AS r`;
        return {
          fn: settings,
          execute: Object.fromEntries(acl.map((row) => [row.role, row.ok])),
          comment: text ?? '',
        };
      };
      // The function as 0336 left it (0340 dropped first: a result type cannot change in place).
      await tx.unsafe('DROP FUNCTION IF EXISTS purge_messages(int)');
      await tx.unsafe(readFileSync(join(MIGRATIONS, '0336_purge_messages_bounded.sql'), 'utf8'));
      const before = await state();
      await tx.unsafe(MIGRATION);
      return { before, after: await state() };
    });
    expect(seen.after.fn).toEqual(seen.before.fn);
    expect(seen.after.execute).toEqual(seen.before.execute);
    expect(seen.after.execute).toEqual({
      app_worker: true,
      app_api: false,
      app_admin_api: false,
      app_queue: false,
      app_readonly: false,
      public: false,
    });
    // The comment keeps 0336's text up to its own sentence, and adds 0340's.
    const kept = seen.before.comment.split(' (0336).')[0]!;
    expect(kept.length).toBeGreaterThan(200);
    expect(seen.after.comment).toContain(kept);
    expect(seen.after.comment).toContain('o_media_checked');
  });

  test('a second run changes nothing: definitions, grants, indexes, trigger and stamps stay', async () => {
    const seen = await rolledBack(async (tx) => {
      const state = async () => {
        const fns = await tx<{ name: string; def: string; acl: string | null }[]>`
          SELECT p.proname AS name, md5(pg_get_functiondef(p.oid)) AS def, p.proacl::text AS acl
            FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
             AND p.proname IN ('purge_messages', 'message_attachment_carriers_unstamp')
           ORDER BY p.proname`;
        const [rest] = await tx<{ indexes: string; trigger: string; stamped: number }[]>`
          SELECT (SELECT string_agg(pg_get_indexdef(c.oid), ';' ORDER BY c.relname) FROM pg_class c
                   WHERE c.relname IN ('idx_messages_media_pending', 'idx_msg_att_media',
                                       'idx_reports_message_subject')) AS indexes,
                 (SELECT pg_get_triggerdef(oid) FROM pg_trigger
                   WHERE tgname = 'trg_msg_att_media_gone') AS trigger,
                 (SELECT count(*)::int FROM messages WHERE media_released_at IS NOT NULL) AS stamped`;
        return { fns: fns.map((r) => ({ ...r })), ...rest! };
      };
      await tx.unsafe(MIGRATION);
      const before = await state();
      await tx.unsafe(MIGRATION);
      return { before, after: await state() };
    });
    expect(seen.after).toEqual(seen.before);
    expect(seen.before.fns).toHaveLength(2);
  });

  test('the walk, the "still carried" probe and the hold check can each use their index', async () => {
    const [m, a, b] = [randomUUID(), randomUUID(), randomUUID()];
    const plans = await rolledBack(async (tx) => ({
      children: (
        await tx<{ name: string }[]>`
          SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
           WHERE i.inhparent = 'idx_messages_media_pending'::regclass`
      ).map((r) => r.name),
      walk: await planOf(
        tx,
        `SELECT conversation_id, id FROM messages
          WHERE deleted_at IS NOT NULL AND media_released_at IS NULL
            AND deleted_at <= now() - interval '30 days'`,
      ),
      carried: await planOf(
        tx,
        `SELECT 1 FROM message_attachments o WHERE o.media_id = '${randomUUID()}'::uuid`,
      ),
      reports: await planOf(
        tx,
        `SELECT 1 FROM reports r
          WHERE (r.subject_type = 'message' AND r.subject_id = '${m}'::uuid)
             OR (r.reported_user_id IN ('${a}'::uuid, '${b}'::uuid)
                 AND r.reporter_id IN ('${a}'::uuid, '${b}'::uuid))`,
      ),
    }));
    // Each partition's scan uses that partition's child of idx_messages_media_pending.
    expect(plans.children.length).toBeGreaterThan(1);
    expect(plans.walk).not.toContain('Seq Scan');
    const used = [...plans.walk.matchAll(/Index (?:Only )?Scan using (\S+)/g)].map((x) => x[1]);
    expect(used.length).toBeGreaterThan(0);
    expect(used.every((name) => plans.children.includes(name!))).toBe(true);
    expect(plans.carried).toContain('idx_msg_att_media');
    expect(plans.reports).toContain('idx_reports_message_subject');
    expect(plans.reports).toContain('BitmapOr');
  });

  test('pin: message_purge_held() is the definition 0336 pinned', async () => {
    const [row] = await owner<{ md5: string }[]>`
      SELECT md5(pg_get_functiondef(${HELD_PIN}::regprocedure)) AS md5`;
    expect(row!.md5).toBe(HELD_MD5);
  });
});
