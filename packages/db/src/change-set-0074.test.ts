import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady, withSharedTablesLock } from './test-env';

// Proves migration 0074_messaging_send_bounds.sql and its roles.sql grants
// (MOD-08-DB-followup-send-bounds, P-0458, TRX-250) on a real database: the state and column
// bounds of the MOD-08 member INSERT policies as the member API (app_api), the member column
// grants, and send_intro_message(). Each bound has its own assertion, so dropping any one clause
// fails a test. Fixtures are written as the worker (BYPASSRLS); every row is synthetic and removed
// again or rolled back.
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

type Tx = postgres.TransactionSql;
const made: string[] = [];

class Rollback extends Error {}
const rolledBack = async <T>(
  sql: postgres.Sql,
  setup: (tx: Tx) => Promise<unknown>,
  run: (tx: Tx) => Promise<T>,
): Promise<T> => {
  let value: T | undefined;
  await sql
    .begin(async (tx) => {
      await setup(tx);
      value = await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return value as T;
};

/** One member API transaction with the member context set; always rolled back. */
const asMember = <T>(memberId: string, run: (tx: Tx) => Promise<T>): Promise<T> =>
  rolledBack(api, (tx) => tx`SELECT set_config('app.user_id', ${memberId}, true)`, run);

/**
 * As app_api with one more column grant than roles.sql gives, in a rolled-back owner transaction:
 * shows a policy clause holds on its own, behind the column grant that also covers it.
 */
const asMemberWithGrant = <T>(grant: string, memberId: string, run: (tx: Tx) => Promise<T>) =>
  rolledBack(
    owner,
    async (tx) => {
      await tx.unsafe(grant);
      await tx`SET LOCAL ROLE app_api`;
      await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
    },
    run,
  );

/** 'ok', or the SQLSTATE the statement was refused with; in a savepoint, so the tx goes on. */
const attempt = async (tx: Tx, run: (inner: Tx) => PromiseLike<unknown>): Promise<string> => {
  try {
    await tx.savepoint(async (inner) => {
      await run(inner);
    });
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

/** The SQLSTATE and message a statement was refused with, or 'ok'. */
const refusal = async (tx: Tx, run: (inner: Tx) => PromiseLike<unknown>): Promise<string> => {
  try {
    await tx.savepoint(async (inner) => {
      await run(inner);
    });
    return 'ok';
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    return `${code} ${message}`;
  }
};

const newMember = async () => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, is_verified, verified_at)
    VALUES (${`p0458-${randomUUID()}@example.test`}, 'Synthetic', 'ACTIVE', true, now())
    RETURNING id`;
  made.push(row!.id);
  return row!.id;
};

const newConversation = async (a: string, b: string, state: 'open' | 'closed' = 'open') => {
  const [low, high] = a < b ? [a, b] : [b, a];
  const [conv] = await worker<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b, state, closed_at, closed_reason)
    VALUES ('direct_spec', ${low}, ${high}, ${state},
            ${state === 'closed' ? new Date() : null}, ${state === 'closed' ? 'declined' : null})
    RETURNING id`;
  await worker`
    INSERT INTO conversation_participants (conversation_id, user_id)
    VALUES (${conv!.id}, ${a}), (${conv!.id}, ${b})`;
  return conv!.id;
};

/** A message of `sender` in `conversationId`; created_at as text (the key keeps microseconds). */
const newMessage = async (conversationId: string, sender: string) => {
  const [row] = await worker<{ id: string; created_at: string }[]>`
    INSERT INTO messages (conversation_id, sender_id, body)
    VALUES (${conversationId}, ${sender}, 'Synthetic') RETURNING id, created_at::text AS created_at`;
  return row!;
};

/** A match of a and b with its intro session (record_reaction() as the worker), still waiting. */
const newIntro = async (a: string, b: string) => {
  await worker`SELECT * FROM record_reaction(${a}, ${b}, 'like', ${randomUUID()})`;
  const [row] = await worker<{ s: string }[]>`
    SELECT o_intro_session_id AS s FROM record_reaction(${b}, ${a}, 'like', ${randomUUID()})`;
  return row!.s;
};

/** Both members present: the session goes live as the presence flow makes it. */
const makeLive = (sessionId: string) => worker`
  UPDATE intro_sessions
     SET a_opened_at = now(), b_opened_at = now(), started_at = now(),
         ends_at = now() + make_interval(secs => duration_s), status = 'live'
   WHERE id = ${sessionId}`;

const newMedia = async (userId: string, kind: 'voice_intro' | 'chat_image') => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, duration_ms)
    VALUES (${userId}, ${kind}, ${`test/p0458/${randomUUID()}`},
            ${kind === 'voice_intro' ? 'audio/ogg' : 'image/jpeg'}, 10,
            ${kind === 'voice_intro' ? 1000 : null})
    RETURNING id`;
  return row!.id;
};

let a: string;
let b: string;
let outsider: string;
let other: string;
let thread: string;
let closedThread: string;
let otherThread: string;
let threadMessage: { id: string; created_at: string };
let otherMessage: { id: string; created_at: string };
let liveSession: string;
let waitingSession: string;
let aVoice: string;
let bVoice: string;
let aImage: string;

beforeAll(async () => {
  if (!ready) return;
  [a, b, outsider, other] = [
    await newMember(),
    await newMember(),
    await newMember(),
    await newMember(),
  ];
  thread = await newConversation(a, b);
  closedThread = await newConversation(a, b, 'closed');
  otherThread = await newConversation(outsider, other);
  threadMessage = await newMessage(thread, b);
  otherMessage = await newMessage(otherThread, outsider);
  liveSession = await newIntro(a, b);
  await makeLive(liveSession);
  waitingSession = await newIntro(a, outsider);
  [aVoice, bVoice, aImage] = [
    await newMedia(a, 'voice_intro'),
    await newMedia(b, 'voice_intro'),
    await newMedia(a, 'chat_image'),
  ];
});

afterAll(async () => {
  if (ready && made.length > 0) {
    await worker`DELETE FROM reaction_history WHERE actor_id = ANY(${made}) OR target_id = ANY(${made})`;
    // Conversations cascade into messages, as users do: both wait for partition DDL (40P01).
    await withSharedTablesLock(async () => {
      await worker`DELETE FROM conversations WHERE user_a = ANY(${made}) OR user_b = ANY(${made})`;
      await worker`DELETE FROM users WHERE id = ANY(${made})`;
    });
  }
  await Promise.all([api.end(), worker.end(), owner.end()]);
}, 120_000);

/** Sets one column of a's participant row in `thread` as the worker for `run`, then clears it. */
const withParticipantState = async <T>(
  column: 'read_only_reason' | 'hidden_at',
  run: () => Promise<T>,
): Promise<T> => {
  const value = column === 'read_only_reason' ? 'plan_lapsed' : new Date().toISOString();
  await worker`
    UPDATE conversation_participants SET ${worker(column)} = ${value}
     WHERE conversation_id = ${thread} AND user_id = ${a}`;
  try {
    return await run();
  } finally {
    await worker`
      UPDATE conversation_participants SET ${worker(column)} = NULL
       WHERE conversation_id = ${thread} AND user_id = ${a}`;
  }
};

describe.skipIf(!ready)('0074 · messages_send', () => {
  const send = (tx: Tx, conversationId: string) =>
    attempt(
      tx,
      (i) => i`
      INSERT INTO messages (conversation_id, sender_id, body) VALUES (${conversationId}, ${a}, 'Synthetic')`,
    );

  test('a member sends text and a date invite in an open thread, through the parent', async () => {
    const seen = await asMember(a, async (tx) => ({
      text: await send(tx, thread),
      dateInvite: await attempt(
        tx,
        (i) => i`
        INSERT INTO messages (conversation_id, sender_id, kind) VALUES (${thread}, ${a}, 'date_invite')`,
      ),
    }));
    expect(seen).toEqual({ text: 'ok', dateInvite: 'ok' });
    // app_api holds nothing on any partition: the parent's grant is the one checked.
    const [held] = await worker<{ n: number; parts: number }[]>`
      SELECT count(*) FILTER (WHERE has_table_privilege('app_api', c.oid, 'INSERT'))::int AS n,
             count(*)::int AS parts
        FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
       WHERE i.inhparent = 'messages'::regclass`;
    expect(held).toMatchObject({ n: 0 });
    expect(held!.parts).toBeGreaterThan(0);
  });

  test('a send into a closed conversation is refused (42501)', async () => {
    expect(await asMember(a, (tx) => send(tx, closedThread))).toBe('42501');
  });

  test('a send from a read-only participant row is refused (42501)', async () => {
    const seen = await withParticipantState('read_only_reason', () =>
      asMember(a, (tx) => send(tx, thread)),
    );
    expect(seen).toBe('42501');
  });

  test('a send from a hidden participant row is refused (42501)', async () => {
    const seen = await withParticipantState('hidden_at', () =>
      asMember(a, (tx) => send(tx, thread)),
    );
    expect(seen).toBe('42501');
  });

  test.each(['system', 'intro_recap'])('kind %s is refused (42501)', async (kind) => {
    const seen = await asMember(a, (tx) =>
      attempt(
        tx,
        (i) => i`
        INSERT INTO messages (conversation_id, sender_id, kind, body)
        VALUES (${thread}, ${a}, ${kind}, 'Synthetic')`,
      ),
    );
    expect(seen).toBe('42501');
  });

  const SERVER_COLUMNS = [
    ['created_at', "now() - interval '1 day'"],
    ['safety_verdict', "'clean'"],
    ['safety_flags', "'{}'"],
    ['edited_at', 'now()'],
    ['deleted_at', 'now()'],
  ] as const;
  test.each(SERVER_COLUMNS)(
    'server column %s on insert is refused (42501)',
    async (column, value) => {
      const seen = await asMember(a, (tx) =>
        attempt(tx, (i) =>
          i.unsafe(
            `INSERT INTO messages (conversation_id, sender_id, body, ${column})
           VALUES ($1, $2, 'Synthetic', ${value})`,
            [thread, a],
          ),
        ),
      );
      expect(seen).toBe('42501');
    },
  );

  test('a column named with DEFAULT still needs the grant (42501)', async () => {
    const seen = await asMember(a, (tx) =>
      attempt(
        tx,
        (i) => i`
        INSERT INTO messages (conversation_id, sender_id, body, created_at)
        VALUES (${thread}, ${a}, 'Synthetic', DEFAULT)`,
      ),
    );
    expect(seen).toBe('42501');
  });
});

describe.skipIf(!ready)('0074 · member updates no longer reach hidden_at or edited_at', () => {
  test('hidden_at on a participant row and edited_at on an own message are refused (42501)', async () => {
    const mine = await newMessage(thread, a);
    const seen = await asMember(a, async (tx) => ({
      hide: await attempt(
        tx,
        (i) => i`
        UPDATE conversation_participants SET hidden_at = NULL WHERE conversation_id = ${thread}`,
      ),
      edit: await attempt(
        tx,
        (i) => i`
        UPDATE messages SET edited_at = now() WHERE id = ${mine.id}`,
      ),
      softDelete: await attempt(
        tx,
        (i) => i`
        UPDATE messages SET deleted_at = now() WHERE id = ${mine.id}`,
      ),
      archive: await attempt(
        tx,
        (i) => i`
        UPDATE conversation_participants SET archived_at = now() WHERE conversation_id = ${thread}`,
      ),
    }));
    // softDelete: refused since migration 0087 (TRX-262), which moved deletes to delete_message().
    expect(seen).toEqual({ hide: '42501', edit: '42501', softDelete: '42501', archive: 'ok' });
  });
});

describe.skipIf(!ready)('0074 · intro_messages_send', () => {
  const voice = (tx: Tx, sessionId: string, mediaId: string) =>
    attempt(
      tx,
      (i) => i`
      INSERT INTO intro_messages (intro_session_id, sender_id, kind, media_id, duration_ms)
      VALUES (${sessionId}, ${a}, 'voice', ${mediaId}, 1000)`,
    );

  test('a voice intro with the sender’s own media in a live session is written', async () => {
    expect(await asMember(a, (tx) => voice(tx, liveSession, aVoice))).toBe('ok');
  });

  test('an intro message in a session that is not live is refused (42501)', async () => {
    expect(await asMember(a, (tx) => voice(tx, waitingSession, aVoice))).toBe('42501');
  });

  test('an intro message with another member’s media is refused (42501)', async () => {
    expect(await asMember(a, (tx) => voice(tx, liveSession, bVoice))).toBe('42501');
  });

  test('an intro message with own media of another kind than voice_intro is refused (42501)', async () => {
    expect(await asMember(a, (tx) => voice(tx, liveSession, aImage))).toBe('42501');
  });

  const SERVER_COLUMNS = [
    ['kept', 'true'],
    ['transcript', "'Synthetic'"],
    ['delete_after', "now() + interval '1 year'"],
    ['safety_verdict', "'clean'"],
    ['created_at', 'now()'],
  ] as const;
  test.each(SERVER_COLUMNS)(
    'server column %s on insert is refused (42501)',
    async (column, value) => {
      const seen = await asMember(a, (tx) =>
        attempt(tx, (i) =>
          i.unsafe(
            `INSERT INTO intro_messages (intro_session_id, sender_id, kind, body, ${column})
           VALUES ($1, $2, 'text', 'Synthetic', ${value})`,
            [liveSession, a],
          ),
        ),
      );
      expect(seen).toBe('42501');
    },
  );
});

describe.skipIf(!ready)('0074 · dm_requests_send', () => {
  // A pair of its own: dm_requests.conversation_id is unique, one live thread per pair.
  let spec: string;
  let fresh: string;
  beforeAll(async () => {
    if (!ready) return;
    fresh = await newMember();
    spec = await newConversation(b, fresh);
  });

  const request = (tx: Tx, extra = '', values = '') =>
    attempt(tx, (i) =>
      i.unsafe(
        `INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note${extra})
         VALUES ($1, $2, $3, 'direct_spec', 'Synthetic'${values})`,
        [spec, b, fresh],
      ),
    );

  test('a pending request is written, with the server columns at their defaults', async () => {
    const seen = await asMember(b, async (tx) => {
      const result = await request(tx);
      const [row] = await tx<
        {
          status: string;
          spam: number | null;
          cross: boolean;
          days: number;
          responded: Date | null;
        }[]
      >`
        SELECT status::text AS status, spam_score AS spam, is_cross_border AS cross,
               round(extract(epoch FROM expires_at - now()) / 86400)::int AS days, responded_at AS responded
          FROM dm_requests WHERE conversation_id = ${spec}`;
      return { result, row };
    });
    expect(seen).toEqual({
      result: 'ok',
      row: { status: 'pending', spam: null, cross: false, days: 14, responded: null },
    });
  });

  test.each([
    ['status', ', status', ", 'accepted'"],
    ['responded_at', ', responded_at', ', now()'],
    ['spam_score', ', spam_score', ', 0'],
    ['is_cross_border', ', is_cross_border', ', true'],
    ['expires_at', ', expires_at', ", now() + interval '1 year'"],
  ] as const)('server column %s on insert is refused (42501)', async (_column, extra, values) => {
    expect(await asMember(b, (tx) => request(tx, extra, values))).toBe('42501');
  });

  // Behind the column grant: with status and responded_at granted, the policy still refuses.
  test('the policy refuses a request not written pending (42501)', async () => {
    const seen = await asMemberWithGrant(
      'GRANT INSERT (status, responded_at) ON dm_requests TO app_api',
      b,
      async (tx) => ({
        accepted: await request(tx, ', status, responded_at', ", 'accepted', now()"),
        filtered: await request(tx, ', status', ", 'filtered'"),
        pending: await request(tx, ', status', ", 'pending'"),
      }),
    );
    expect(seen).toEqual({ accepted: '42501', filtered: '42501', pending: 'ok' });
  });

  test('the policy refuses a request with responded_at set (42501)', async () => {
    // Pending with responded_at would also break the table CHECK (23514); the policy refuses first.
    const seen = await asMemberWithGrant(
      'GRANT INSERT (status, responded_at) ON dm_requests TO app_api',
      b,
      (tx) => request(tx, ', responded_at', ', now()'),
    );
    expect(seen).toBe('42501');
  });
});

describe.skipIf(!ready)('0074 · message_reactions_add', () => {
  const react = (tx: Tx, message: { id: string; created_at: string }) =>
    attempt(
      tx,
      (i) => i`
      INSERT INTO message_reactions (conversation_id, message_id, message_created_at, user_id, emoji)
      VALUES (${thread}, ${message.id}, ${message.created_at}::text::timestamptz, ${a}, 'ok')`,
    );

  test('a reaction on a message of the thread is written', async () => {
    expect(await asMember(a, (tx) => react(tx, threadMessage))).toBe('ok');
  });

  test('a reaction naming the thread with a message of another conversation is refused (42501)', async () => {
    expect(await asMember(a, (tx) => react(tx, otherMessage))).toBe('42501');
  });
});

describe.skipIf(!ready)('0074 · send_intro_message()', () => {
  type Call = {
    session?: string;
    sender?: string;
    kind?: 'text' | 'voice';
    body?: string | null;
    media?: string | null;
    duration?: number | null;
    verdict?: string;
  };
  const call = (tx: Tx, c: Call = {}) => {
    const kind = c.kind ?? 'text';
    return tx<
      {
        sender_id: string;
        safety_verdict: string;
        kept: boolean;
        transcript: string | null;
        days: number;
      }[]
    >`
      SELECT sender_id, safety_verdict::text AS safety_verdict, kept, transcript,
             round(extract(epoch FROM delete_after - now()) / 86400)::int AS days
        FROM send_intro_message(${c.session ?? liveSession}, ${c.sender ?? a},
                                ${kind}::prompt_answer_kind_t,
                                ${c.body === undefined ? (kind === 'text' ? 'Synthetic' : null) : c.body},
                                ${c.media ?? null}::uuid,
                                ${c.duration === undefined ? (kind === 'voice' ? 1000 : null) : c.duration}::int,
                                ${c.verdict ?? 'clean'}::safety_verdict_t)`;
  };

  test('a clean text and a warned voice note are stored with the server columns set', async () => {
    const seen = await asMember(a, async (tx) => (await call(tx))[0]);
    expect(seen).toEqual({
      sender_id: a,
      safety_verdict: 'clean',
      kept: false,
      transcript: null,
      days: 30,
    });
    const warned = await asMember(
      a,
      async (tx) => (await call(tx, { kind: 'voice', media: aVoice, verdict: 'warned' }))[0],
    );
    expect(warned).toMatchObject({ safety_verdict: 'warned', kept: false, transcript: null });
  });

  test('delete_after follows intro.audio_retention_days', async () => {
    const seen = await rolledBack(
      owner,
      async (tx) => {
        await tx`UPDATE remote_config SET value = '7'::jsonb WHERE key = 'intro.audio_retention_days'`;
        await tx`SET LOCAL ROLE app_api`;
        await tx`SELECT set_config('app.user_id', ${a}, true)`;
      },
      async (tx) => (await call(tx))[0]?.days,
    );
    expect(seen).toBe(7);
  });

  test('the worker writes with no member context', async () => {
    const seen = await rolledBack(
      worker,
      async () => {},
      async (tx) => (await call(tx, { sender: b }))[0]?.sender_id,
    );
    expect(seen).toBe(b);
  });

  test('the actor guard: another sender, and the member login with no member context', async () => {
    const mismatch = await asMember(a, (tx) => refusal(tx, (i) => call(i, { sender: b })));
    expect(mismatch).toBe('42501 actor mismatch');
    const noContext = await rolledBack(
      api,
      async () => {},
      (tx) => refusal(tx, (i) => call(i)),
    );
    expect(noContext).toBe('42501 member context required');
  });

  test('a sender outside the pair, or an unknown session, is not a participant (42501)', async () => {
    const seen = await asMember(outsider, async (tx) => ({
      outsider: await refusal(tx, (i) => call(i, { sender: outsider })),
      unknown: await refusal(tx, (i) => call(i, { sender: outsider, session: randomUUID() })),
    }));
    expect(seen).toEqual({
      outsider: '42501 not a participant',
      unknown: '42501 not a participant',
    });
  });

  test('a session that is not live is refused (55000)', async () => {
    const seen = await asMember(a, (tx) =>
      refusal(tx, (i) => call(i, { session: waitingSession })),
    );
    expect(seen).toBe('55000 intro not live');
  });

  test('media of another member, or of another kind, is refused (42501)', async () => {
    const seen = await asMember(a, async (tx) => ({
      others: await refusal(tx, (i) => call(i, { kind: 'voice', media: bVoice })),
      kind: await refusal(tx, (i) => call(i, { kind: 'voice', media: aImage })),
    }));
    expect(seen).toEqual({ others: '42501 media not owned', kind: '42501 media not owned' });
  });

  test('a blocked verdict is refused (22023)', async () => {
    const seen = await asMember(a, (tx) => refusal(tx, (i) => call(i, { verdict: 'blocked' })));
    expect(seen).toBe('22023 safety verdict not allowed');
  });

  test('a second message from the same sender raises unique_violation (23505)', async () => {
    const seen = await asMember(a, async (tx) => ({
      first: await attempt(tx, (i) => call(i)),
      second: await attempt(tx, (i) => call(i)),
    }));
    expect(seen).toEqual({ first: 'ok', second: '23505' });
  });

  test('EXECUTE: app_api and app_worker only', async () => {
    const [grants] = await worker<{ api: boolean; wrk: boolean; adm: boolean; pub: boolean }[]>`
      SELECT has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS wrk,
             has_function_privilege('app_admin_api', p.oid, 'EXECUTE') AS adm,
             has_function_privilege('app_readonly', p.oid, 'EXECUTE') AS pub
        FROM pg_proc p WHERE p.proname = 'send_intro_message'`;
    expect(grants).toEqual({ api: true, wrk: true, adm: false, pub: false });
  });
});
