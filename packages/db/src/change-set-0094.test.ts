import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0094_intro_audio_purge.sql (MOD-08-WRK-02, P-0473; TRX-269): what
// claim_intro_purge() takes and finish_intro_purge() deletes (intro messages not kept and past
// delete_after, with their voice_intro assets), what intro_purge_held() keeps (legal holds on
// either member or the conversation opened from the session; reports between the pair that are
// unresolved, held or missing their snapshot; a report, evidence or appeal pointing at the voice
// note), and that only app_worker may call the two worker functions. Every case runs as the owner
// in a transaction rolled back at its end; counts are read on this case's own rows.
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

const member = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, is_verified, verified_at, status, onboarding_step)
    VALUES (${`intro-purge-${run}-${n}@example.invalid`}, 'P', 'ACTIVE', true, now(), 'active', 10)
    RETURNING id::text AS id`;
  return row!.id;
};

type Intro = { session: string; a: string; b: string; text: string; voice: string; media: string };

/**
 * A matched pair's intro session with one text from a and one voice note from b, both due
 * (`daysPast` days past delete_after; negative: not due yet), not kept.
 */
const intro = async (tx: Tx, daysPast = 1): Promise<Intro> => {
  const [x, y] = [await member(tx), await member(tx)];
  const [a, b] = x < y ? [x, y] : [y, x];
  await tx`SELECT * FROM record_reaction(${a}, ${b}, 'like', ${crypto.randomUUID()})`;
  const [s] = await tx<{ id: string }[]>`
    SELECT o_intro_session_id::text AS id FROM record_reaction(${b}, ${a}, 'like', ${crypto.randomUUID()})`;
  const [m] = await tx<{ id: string }[]>`
    INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, duration_ms)
    VALUES (${b}, 'voice_intro', ${`test/p0473/${crypto.randomUUID()}`}, 'audio/ogg', 10, 1000)
    RETURNING id::text AS id`;
  const when = `${daysPast} days`;
  const [t] = await tx<{ id: string }[]>`
    INSERT INTO intro_messages (intro_session_id, sender_id, kind, body, delete_after)
    VALUES (${s!.id}, ${a}, 'text', 'hello', now() - ${when}::interval) RETURNING id::text AS id`;
  const [v] = await tx<{ id: string }[]>`
    INSERT INTO intro_messages (intro_session_id, sender_id, kind, media_id, duration_ms, delete_after)
    VALUES (${s!.id}, ${b}, 'voice', ${m!.id}, 1000, now() - ${when}::interval) RETURNING id::text AS id`;
  return { session: s!.id, a, b, text: t!.id, voice: v!.id, media: m!.id };
};

/** Intro rows and voice asset of this intro still there: [messages, assets]. */
const left = async (tx: Tx, i: Intro) => {
  const [row] = await tx<{ messages: number; media: number }[]>`
    SELECT (SELECT count(*) FROM intro_messages WHERE intro_session_id = ${i.session})::int AS messages,
           (SELECT count(*) FROM media_assets WHERE id = ${i.media})::int AS media`;
  return [row!.messages, row!.media];
};

const admin = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`intro-purge-admin-${run}-${n}@example.invalid`}, 'Purge Admin', 'Purger') RETURNING id::text AS id`;
  return row!.id;
};

const hold = async (tx: Tx, kind: string, id: string, status = 'live') =>
  tx`INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
     VALUES (${kind}, ${id}, 'Synthetic hold', ${await admin(tx)}, now() + interval '30 days', ${status})`;

const report = async (
  tx: Tx,
  over: {
    subjectType: 'user' | 'media' | 'message';
    subjectId?: string;
    reporter: string;
    reported: string;
    status?: string;
    include?: boolean;
  },
) => {
  const resolved = over.status && !['open', 'triaged', 'in_review'].includes(over.status);
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO reports (reporter_id, reported_user_id, subject_type, subject_id, context, reason_key,
                         include_messages, status, severity, sla_due_at, resolved_at)
    VALUES (${over.reporter}, ${over.reported}, ${over.subjectType}::report_subject_t, ${over.subjectId ?? null},
            'chat_actions', 'other', ${over.include ?? false}, ${over.status ?? 'open'}::report_status_t, 2,
            now() + interval '1 day', ${resolved ? new Date() : null})
    RETURNING id::text AS id`;
  return row!.id;
};

type Claim = { o_ids: string[]; o_storage_keys: string[]; o_held: number };

/** One claim and finish, as the job runs them; returns what was claimed and deleted. */
const purge = async (tx: Tx, batch = 1000) => {
  const [claim] = await tx<Claim[]>`SELECT * FROM claim_intro_purge(${batch}::int)`;
  const [done] = await tx<{ o_messages: number; o_media: number }[]>`
    SELECT * FROM finish_intro_purge(${tx.array(claim!.o_ids)}::uuid[])`;
  return { claim: claim!, done: done! };
};

describe.skipIf(!ready)('migration 0094: the intro purge', () => {
  test('due and not kept: text and voice note go, with the voice asset; its key is returned', async () => {
    const seen = await inRollback(async (tx) => {
      const due = await intro(tx, 1);
      const [m] = await tx<
        { key: string }[]
      >`SELECT storage_key AS key FROM media_assets WHERE id = ${due.media}`;
      const { claim } = await purge(tx);
      return {
        claimed: [due.text, due.voice].every((id) => claim.o_ids.includes(id)),
        key: claim.o_storage_keys.includes(m!.key),
        left: await left(tx, due),
      };
    });
    expect(seen).toEqual({ claimed: true, key: true, left: [0, 0] });
  });

  test('kept, or not due yet: both stay', async () => {
    const seen = await inRollback(async (tx) => {
      const kept = await intro(tx, 1);
      await tx`UPDATE intro_messages SET kept = true WHERE intro_session_id = ${kept.session}`;
      const early = await intro(tx, -1);
      await purge(tx);
      return [await left(tx, kept), await left(tx, early)];
    });
    expect(seen).toEqual([
      [2, 1],
      [2, 1],
    ]);
  });

  test('legal holds on either member or the session’s conversation keep it; a released hold does not', async () => {
    const seen = await inRollback(async (tx) => {
      const onA = await intro(tx);
      await hold(tx, 'user', onA.a);
      const onB = await intro(tx);
      await hold(tx, 'user', onB.b, 'pending_approval');
      const onConversation = await intro(tx);
      const [c] = await tx<{ id: string }[]>`
        INSERT INTO conversations (kind, user_a, user_b, match_id, intro_session_id, state, opened_via)
        SELECT 'match', s.user_a, s.user_b, s.match_id, s.id, 'open', 'both_keep'
          FROM intro_sessions s WHERE s.id = ${onConversation.session}
        RETURNING id::text AS id`;
      await hold(tx, 'conversation', c!.id);
      const released = await intro(tx);
      await hold(tx, 'user', released.a, 'rejected');
      const { claim } = await purge(tx);
      return {
        left: await Promise.all([onA, onB, onConversation, released].map((i) => left(tx, i))),
        held: claim.o_held >= 6,
      };
    });
    expect(seen.left).toEqual([
      [2, 1],
      [2, 1],
      [2, 1],
      [0, 0],
    ]);
    expect(seen.held).toBe(true);
  });

  test('reports between the pair (any subject): unresolved, held, or missing a snapshot keep it; resolved, or no messages asked, frees it; others do not hold', async () => {
    const seen = await inRollback(async (tx) => {
      const open = await intro(tx);
      await report(tx, {
        subjectType: 'user',
        reporter: open.b,
        reported: open.a,
        status: 'triaged',
      });
      const held = await intro(tx);
      const r = await report(tx, {
        subjectType: 'user',
        reporter: held.a,
        reported: held.b,
        status: 'actioned',
      });
      await hold(tx, 'report', r);
      const noSnapshot = await intro(tx);
      await report(tx, {
        subjectType: 'user',
        reporter: noSnapshot.a,
        reported: noSnapshot.b,
        status: 'dismissed',
        include: true,
      });
      const otherEvidence = await intro(tx);
      const o = await report(tx, {
        subjectType: 'user',
        reporter: otherEvidence.a,
        reported: otherEvidence.b,
        status: 'dismissed',
        include: true,
      });
      await tx`INSERT INTO report_evidence (report_id, kind, snapshot) VALUES (${o}, 'screenshot', '{}'::jsonb)`;
      const resolved = await intro(tx);
      const d = await report(tx, {
        subjectType: 'user',
        reporter: resolved.a,
        reported: resolved.b,
        status: 'dismissed',
        include: true,
      });
      await tx`INSERT INTO report_evidence (report_id, kind, snapshot) VALUES (${d}, 'message_snapshot', '{}'::jsonb)`;
      // Any subject between the pair holds: here a report about one of their chat messages.
      const aboutMessage = await intro(tx);
      await report(tx, {
        subjectType: 'message',
        subjectId: crypto.randomUUID(),
        reporter: aboutMessage.a,
        reported: aboutMessage.b,
        status: 'open',
      });
      const noMessagesAsked = await intro(tx);
      await report(tx, {
        subjectType: 'user',
        reporter: noMessagesAsked.a,
        reported: noMessagesAsked.b,
        status: 'actioned',
        include: false,
      });
      const outsider = await intro(tx);
      await report(tx, { subjectType: 'user', reporter: await member(tx), reported: outsider.a });
      await purge(tx);
      return Promise.all(
        [
          open,
          held,
          noSnapshot,
          otherEvidence,
          aboutMessage,
          resolved,
          noMessagesAsked,
          outsider,
        ].map((i) => left(tx, i)),
      );
    });
    expect(seen).toEqual([
      [2, 1],
      [2, 1],
      [2, 1],
      [2, 1],
      [2, 1],
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
  });

  test('the voice note itself: a report, evidence or an appeal pointing at its asset keeps the session’s rows', async () => {
    const seen = await inRollback(async (tx) => {
      const reported = await intro(tx);
      await report(tx, {
        subjectType: 'media',
        subjectId: reported.media,
        reporter: reported.a,
        reported: reported.b,
        status: 'dismissed',
      });
      const evidence = await intro(tx);
      const r = await report(tx, {
        subjectType: 'user',
        reporter: await member(tx),
        reported: evidence.b,
        status: 'dismissed',
      });
      await tx`INSERT INTO report_evidence (report_id, kind, media_id) VALUES (${r}, 'media', ${evidence.media})`;
      const appealed = await intro(tx);
      const [rs] = await tx<{ id: string }[]>`
        INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code)
        VALUES (${appealed.b}, 'restricted', '{new_conversations}', 'moderator', 'synthetic')
        RETURNING id::text AS id`;
      const [ap] = await tx<{ id: string }[]>`
        INSERT INTO appeals (user_id, restriction_id, text)
        VALUES (${appealed.b}, ${rs!.id}, 'Synthetic appeal text') RETURNING id::text AS id`;
      await tx`INSERT INTO appeal_evidence (appeal_id, media_id) VALUES (${ap!.id}, ${appealed.media})`;
      await purge(tx);
      // Held through its asset: the voice note stays; the text of the same session has no asset.
      const voices = await Promise.all(
        [reported, evidence, appealed].map(async (i) => {
          const [row] = await tx<{ n: number }[]>`
            SELECT count(*)::int AS n FROM intro_messages WHERE id = ${i.voice}`;
          return row!.n;
        }),
      );
      return voices;
    });
    expect(seen).toEqual([1, 1, 1]);
  });

  test('finish checks again: a row kept or held after the claim stays, and so does its asset', async () => {
    const seen = await inRollback(async (tx) => {
      const late = await intro(tx);
      const [claim] = await tx<Claim[]>`SELECT * FROM claim_intro_purge(1000)`;
      await tx`UPDATE intro_messages SET kept = true WHERE id = ${late.voice}`;
      await hold(tx, 'user', late.a);
      const [done] = await tx<{ o_messages: number; o_media: number }[]>`
        SELECT * FROM finish_intro_purge(${tx.array(claim!.o_ids)}::uuid[])`;
      return {
        claimed: claim!.o_ids.includes(late.voice),
        left: await left(tx, late),
        done: done!,
      };
    });
    expect(seen.claimed).toBe(true);
    expect(seen.left).toEqual([2, 1]);
    expect(seen.done).toMatchObject({ o_media: 0 });
  });

  test('two claimed rows share an asset; one is kept after the claim: the other goes, the asset stays', async () => {
    const seen = await inRollback(async (tx) => {
      const first = await intro(tx);
      const second = await intro(tx);
      await tx`UPDATE intro_messages SET media_id = ${first.media} WHERE id = ${second.voice}`;
      const [claim] = await tx<Claim[]>`SELECT * FROM claim_intro_purge(1000)`;
      await tx`UPDATE intro_messages SET kept = true WHERE id = ${second.voice}`;
      await tx`SELECT * FROM finish_intro_purge(${tx.array(claim!.o_ids)}::uuid[])`;
      const [row] = await tx<{ voice: number; media: string | null }[]>`
        SELECT (SELECT count(*) FROM intro_messages WHERE id = ${first.voice})::int AS voice,
               (SELECT media_id::text FROM intro_messages WHERE id = ${second.voice}) AS media`;
      return {
        claimed: [first.voice, second.voice].every((id) => claim!.o_ids.includes(id)),
        voice: row!.voice,
        // The kept row still points at the asset: it was not deleted from under it.
        stillPoints: row!.media === first.media,
      };
    });
    expect(seen).toEqual({ claimed: true, voice: 0, stillPoints: true });
  });

  test('an asset another row still points at stays when one of them goes, and its key is not returned', async () => {
    const seen = await inRollback(async (tx) => {
      const first = await intro(tx);
      const second = await intro(tx, -1);
      await tx`UPDATE intro_messages SET media_id = ${first.media} WHERE id = ${second.voice}`;
      const [m] = await tx<
        { key: string }[]
      >`SELECT storage_key AS key FROM media_assets WHERE id = ${first.media}`;
      const { claim } = await purge(tx);
      const [row] = await tx<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM media_assets WHERE id = ${first.media}`;
      return {
        claimed: claim.o_ids.includes(first.voice),
        // The object must stay: the unclaimed row still needs it.
        key: claim.o_storage_keys.includes(m!.key),
        first: (await left(tx, first))[0],
        media: row!.n,
      };
    });
    expect(seen).toEqual({ claimed: true, key: false, first: 0, media: 1 });
  });

  test('a send that points a row at the asset and commits while the claim waits for its lock keeps the key out', async () => {
    // Two more connections: `send` stands for the API, `claim` for the worker. Rows are committed
    // here, so they are removed at the end.
    const send = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
    const claim = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
    const users: string[] = [];
    try {
      const [due, later] = await owner.begin(async (tx) => {
        const pair = [await intro(tx), await intro(tx, -1)] as const;
        // One message per sender per session: the send below replaces later's voice note.
        await tx`DELETE FROM intro_messages WHERE id = ${pair[1].voice}`;
        return pair;
      });
      users.push(due.a, due.b, later.a, later.b);
      const [m] = await owner<
        { key: string }[]
      >`SELECT storage_key AS key FROM media_assets WHERE id = ${due.media}`;
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let inserted = () => {};
      const rowIn = new Promise<void>((resolve) => (inserted = resolve));
      const sending = send.begin(async (tx) => {
        await tx`INSERT INTO intro_messages (intro_session_id, sender_id, kind, media_id, duration_ms, delete_after)
                 VALUES (${later.session}, ${later.b}, 'voice', ${due.media}, 1000, now() + interval '1 day')`;
        inserted();
        await held;
      });
      await rowIn;
      let keys: string[] | undefined;
      const claiming = claim
        .begin(async (tx) => {
          const [row] = await tx<Claim[]>`SELECT * FROM claim_intro_purge(1000)`;
          keys = row!.o_storage_keys;
          throw new Rollback();
        })
        .catch((error) => {
          if (!(error instanceof Rollback)) throw error;
        });
      // Commit the send only once the claim is waiting for the asset's lock.
      for (let i = 0; i < 100; i += 1) {
        const [w] = await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE wait_event_type = 'Lock' AND query LIKE '%claim_intro_purge(1000)%'`;
        if (w!.n > 0) break;
        await Bun.sleep(50);
      }
      expect(keys).toBeUndefined();
      release();
      await sending;
      await claiming;
      expect(keys).toBeDefined();
      expect(keys!.includes(m!.key)).toBe(false);
    } finally {
      if (users.length > 0)
        await owner`DELETE FROM users WHERE id = ANY (${owner.array(users)}::uuid[])`;
      await send.end();
      await claim.end();
    }
  });

  test('two claimed rows on one asset return its key once', async () => {
    const seen = await inRollback(async (tx) => {
      const first = await intro(tx);
      const second = await intro(tx);
      await tx`UPDATE intro_messages SET media_id = ${first.media} WHERE id = ${second.voice}`;
      const [m] = await tx<
        { key: string }[]
      >`SELECT storage_key AS key FROM media_assets WHERE id = ${first.media}`;
      const { claim } = await purge(tx);
      return claim.o_storage_keys.filter((k) => k === m!.key).length;
    });
    expect(seen).toBe(1);
  });

  test('a batch takes at most its size; the batch and the id list are bounded', async () => {
    const seen = await inRollback(async (tx) => {
      await intro(tx);
      await intro(tx);
      const [claim] = await tx<Claim[]>`SELECT * FROM claim_intro_purge(1)`;
      return claim!.o_ids.length;
    });
    expect(seen).toBe(1);
    await expect(owner`SELECT * FROM claim_intro_purge(0)`).rejects.toMatchObject({
      code: '22023',
    });
    await expect(owner`SELECT * FROM claim_intro_purge(1001)`).rejects.toMatchObject({
      code: '22023',
    });
    await expect(owner`SELECT * FROM finish_intro_purge(NULL)`).rejects.toMatchObject({
      code: '22023',
    });
  });

  test('nothing due: one row with empty lists', async () => {
    const seen = await inRollback(async (tx) => {
      await tx`UPDATE intro_messages SET kept = true WHERE NOT kept AND delete_after <= now()`;
      const [claim] = await tx<Claim[]>`SELECT * FROM claim_intro_purge(10)`;
      return claim;
    });
    expect(seen).toMatchObject({ o_ids: [], o_storage_keys: [] });
  });

  test('run as their owner, pinned search_path; only app_worker may execute them', async () => {
    for (const sig of ['claim_intro_purge(int)', 'finish_intro_purge(uuid[])']) {
      const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
        SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = ${sig}::regprocedure`;
      expect(fn).toEqual({ definer: true, config: ['search_path=public, pg_temp'] });
      const roles = [
        'app_worker',
        'app_api',
        'app_admin_api',
        'app_queue',
        'app_readonly',
        'public',
      ];
      const rows = await owner<{ role: string; ok: boolean }[]>`
        SELECT r AS role, has_function_privilege(r, ${sig}, 'EXECUTE') AS ok FROM unnest(${roles}::text[]) AS r`;
      expect(Object.fromEntries(rows.map((row) => [row.role, row.ok]))).toEqual({
        app_worker: true,
        app_api: false,
        app_admin_api: false,
        app_queue: false,
        app_readonly: false,
        public: false,
      });
    }
    const [held] = await owner<{ ok: boolean }[]>`
      SELECT has_function_privilege('app_worker', 'intro_purge_held(uuid, uuid)', 'EXECUTE') AS ok`;
    expect(held!.ok).toBe(false);
  });
});
