import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0139_support_access.sql (MOD-14-DB-followup-support-rls, P-0539; TRX-324;
// GAP-MOD14-19) with roles.sql: row-level security on the member-owned Support tables. What a
// member reads (their own tickets and feedback and votes; their tickets' messages, never an
// internal note), the only member writes (their own feedback, their own vote and its answer; a
// visitor's vote with no member set), every other write refused, and staff unaffected. Each case
// runs in an owner transaction that is rolled back; the member is the API login's role with
// app.user_id.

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
 * The fixture: member A has a ticket with their message, an agent reply and an internal note,
 * feedback and a vote; member B has a ticket and a vote of their own. One published-shape article.
 */
const world = async (tx: Tx) => {
  const person = async () => {
    n += 1;
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`sra.${run}.${n}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    return row!.id;
  };
  const [A, B] = [await person(), await person()];
  const [agent] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
    VALUES (${`sra.${run}.${n}@1minit.com`}, 'Synthetic Agent', 'Agent', 'active', 'not-a-real-hash')
    RETURNING id::text AS id`;
  const [category] = await tx<{ id: number }[]>`
    INSERT INTO help_categories (key, title_key, icon)
    VALUES (${`sra_${run}_${n}`}, 'help.test', 'info') RETURNING id`;
  const [article] = await tx<{ id: string }[]>`
    INSERT INTO help_articles (category_id, slug, locale, title)
    VALUES (${category!.id}, ${`sra-${run}-${n}`}, 'en', 'Synthetic help') RETURNING id::text AS id`;
  const ticket = async (user: string) => {
    const [row] = await tx<{ id: string }[]>`
      INSERT INTO support_tickets (user_id, channel, subject)
      VALUES (${user}, 'in_app_chat', 'Synthetic') RETURNING id::text AS id`;
    return row!.id;
  };
  const [ta, tb] = [await ticket(A), await ticket(B)];
  // The whole world is one transaction, where now() (the column default) is the same for every
  // row: the messages take clock_timestamp(), their real insert time, so `ORDER BY created_at, id`
  // reads them in the order they were written rather than by a random id (P-0611).
  await tx`
    INSERT INTO support_messages (ticket_id, author_kind, author_user_id, body, created_at)
    VALUES (${ta}, 'member', ${A}, 'Hello', clock_timestamp())`;
  await tx`
    INSERT INTO support_messages (ticket_id, author_kind, author_admin_id, body, created_at)
    VALUES (${ta}, 'agent', ${agent!.id}, 'How can I help?', clock_timestamp())`;
  await tx`
    INSERT INTO support_messages
           (ticket_id, author_kind, author_admin_id, body, is_internal_note, created_at)
    VALUES (${ta}, 'agent', ${agent!.id}, 'Staff only', true, clock_timestamp())`;
  await tx`
    INSERT INTO support_messages (ticket_id, author_kind, author_user_id, body, created_at)
    VALUES (${tb}, 'member', ${B}, 'Other member', clock_timestamp())`;
  await tx`INSERT INTO feedback (user_id, rating) VALUES (${A}, 4), (${B}, 2)`;
  await tx`
    INSERT INTO help_article_votes (article_id, user_id, helpful)
    VALUES (${article!.id}, ${B}, false)`;
  return { A, B, ta, tb, article: article!.id };
};

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0139: support row-level security', () => {
  test('row security is on (not forced) for the four member tables', async () => {
    const rows = await owner<{ name: string; on: boolean; forced: boolean }[]>`
      SELECT relname AS name, relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class
       WHERE relname IN ('support_tickets', 'support_messages', 'feedback', 'help_article_votes')
         AND relkind = 'r' ORDER BY relname`;
    expect(rows.map((r) => ({ ...r }))).toEqual(
      ['feedback', 'help_article_votes', 'support_messages', 'support_tickets'].map((name) => ({
        name,
        on: true,
        forced: false,
      })),
    );
  });

  test('a member reads their own tickets and their messages, never an internal note', async () => {
    const seen = await rolledBack(async (tx) => {
      const w = await world(tx);
      return {
        tickets: await asMember(tx, w.A, () =>
          tx<{ id: string }[]>`SELECT id::text AS id FROM support_tickets`.then((r) =>
            r.map((x) => x.id).filter((id) => [w.ta, w.tb].includes(id)),
          ),
        ),
        messages: await asMember(tx, w.A, () =>
          tx<{ body: string }[]>`
            SELECT body FROM support_messages WHERE ticket_id IN (${w.ta}::uuid, ${w.tb}::uuid)
             ORDER BY created_at, id`.then((r) => r.map((x) => x.body)),
        ),
        otherTicket: await asMember(tx, w.A, () =>
          tx`SELECT 1 FROM support_messages WHERE ticket_id = ${w.tb}::uuid`.then((r) => r.length),
        ),
        feedback: await asMember(tx, w.A, () =>
          tx<{ rating: number }[]>`SELECT rating FROM feedback
            WHERE user_id IN (${w.A}::uuid, ${w.B}::uuid)`.then((r) => r.map((x) => x.rating)),
        ),
        votes: await asMember(tx, w.A, () =>
          tx`SELECT 1 FROM help_article_votes WHERE article_id = ${w.article}::uuid`.then(
            (r) => r.length,
          ),
        ),
        ta: w.ta,
      };
    });
    expect(seen.tickets).toEqual([seen.ta]);
    expect(seen.messages).toEqual(['Hello', 'How can I help?']);
    expect(seen.otherTicket).toBe(0);
    expect(seen.feedback).toEqual([4]);
    expect(seen.votes).toBe(0);
  });

  test('with no member set, the member API reads nothing', async () => {
    const counts = await rolledBack(async (tx) => {
      await world(tx);
      return as(tx, 'app_api', null, async () => {
        const [t] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM support_tickets`;
        const [m] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM support_messages`;
        const [f] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM feedback`;
        return [t!.n, m!.n, f!.n];
      });
    });
    expect(counts).toEqual([0, 0, 0]);
  });

  test('member writes: their own feedback and vote, and its answer; nothing else', async () => {
    const outcome = await rolledBack(async (tx) => {
      const w = await world(tx);
      const own = (body: () => Promise<unknown>) => asMember(tx, w.A, body);
      return {
        feedback: await own(() =>
          tx`INSERT INTO feedback (user_id, rating) VALUES (${w.A}, 5)`.then(() => 'ok'),
        ),
        feedbackForB: await own(() =>
          tx`INSERT INTO feedback (user_id, rating) VALUES (${w.B}, 5)`.then(() => 'ok'),
        ),
        feedbackAnon: await own(() =>
          tx`INSERT INTO feedback (user_id, rating) VALUES (NULL, 5)`.then(() => 'ok'),
        ),
        vote: await own(() =>
          tx`INSERT INTO help_article_votes (article_id, user_id, helpful)
             VALUES (${w.article}, ${w.A}, true)`.then(() => 'ok'),
        ),
        voteForB: await own(() =>
          tx`INSERT INTO help_article_votes (article_id, user_id, helpful)
             VALUES (${w.article}, ${w.B}, true)`.then(() => 'ok'),
        ),
        voteAsVisitor: await own(() =>
          tx`INSERT INTO help_article_votes (article_id, anon_device_hash, helpful)
             VALUES (${w.article}, ${Buffer.alloc(32, 1)}, true)`.then(() => 'ok'),
        ),
        change: await own(() =>
          tx`UPDATE help_article_votes SET helpful = false, opened_chat = true
              WHERE user_id = ${w.A}`.then((r) => r.count),
        ),
        changeB: await own(() =>
          tx`UPDATE help_article_votes SET helpful = true WHERE user_id = ${w.B}`.then(
            (r) => r.count,
          ),
        ),
        moveVote: await own(() =>
          tx`UPDATE help_article_votes SET user_id = ${w.B} WHERE user_id = ${w.A}`.then(
            () => 'ok',
          ),
        ),
        deleteVote: await own(() =>
          tx`DELETE FROM help_article_votes WHERE user_id = ${w.A}`.then((r) => r.count),
        ),
        ticket: await own(() =>
          tx`INSERT INTO support_tickets (user_id, channel) VALUES (${w.A}, 'in_app_chat')`.then(
            () => 'ok',
          ),
        ),
        message: await own(() =>
          tx`INSERT INTO support_messages (ticket_id, author_kind, author_user_id, body)
             VALUES (${w.ta}, 'member', ${w.A}, 'More')`.then(() => 'ok'),
        ),
        close: await own(() =>
          tx`UPDATE support_tickets SET status = 'closed' WHERE id = ${w.ta}::uuid`.then(
            (r) => r.count,
          ),
        ),
        readMark: await own(() =>
          tx`UPDATE support_messages SET read_by_member_at = now() WHERE ticket_id = ${w.ta}::uuid`.then(
            (r) => r.count,
          ),
        ),
        deleteTicket: await own(() =>
          tx`DELETE FROM support_tickets WHERE id = ${w.ta}::uuid`.then((r) => r.count),
        ),
        deleteFeedback: await own(() =>
          tx`DELETE FROM feedback WHERE user_id = ${w.A}`.then((r) => r.count),
        ),
        answer: await tx<{ helpful: boolean; opened: boolean }[]>`
          SELECT helpful, opened_chat AS opened FROM help_article_votes WHERE user_id = ${w.A}`.then(
          (r) => r.map((x) => ({ ...x })),
        ),
        status: await tx<{ status: string }[]>`
          SELECT status::text AS status FROM support_tickets WHERE id = ${w.ta}::uuid`.then(
          (r) => r[0]!.status,
        ),
      };
    });
    expect(outcome).toMatchObject({
      feedback: 'ok',
      feedbackForB: '42501',
      feedbackAnon: '42501',
      vote: 'ok',
      voteForB: '42501',
      voteAsVisitor: '42501',
      change: 1,
      changeB: 0,
      moveVote: '42501',
      deleteVote: 0,
      ticket: '42501',
      message: '42501',
      close: 0,
      readMark: 0,
      deleteTicket: 0,
      deleteFeedback: 0,
      answer: [{ helpful: false, opened: true }],
      status: 'open',
    });
  });

  test('a visitor (no member set) votes with a device hash only', async () => {
    const outcome = await rolledBack(async (tx) => {
      const w = await world(tx);
      const visitor = (body: () => Promise<unknown>) => as(tx, 'app_api', null, body);
      return {
        anon: await visitor(() =>
          tx`INSERT INTO help_article_votes (article_id, anon_device_hash, helpful)
             VALUES (${w.article}, ${Buffer.alloc(32, 2)}, true)`.then(() => 'ok'),
        ),
        asMember: await visitor(() =>
          tx`INSERT INTO help_article_votes (article_id, user_id, helpful)
             VALUES (${w.article}, ${w.A}, true)`.then(() => 'ok'),
        ),
        readBack: await visitor(() =>
          tx`SELECT 1 FROM help_article_votes WHERE article_id = ${w.article}::uuid`.then(
            (r) => r.length,
          ),
        ),
      };
    });
    expect(outcome).toEqual({ anon: 'ok', asMember: '42501', readBack: 0 });
  });

  test('the visitor rule: a hash and no member, nothing else; another member’s vote never moves', async () => {
    const outcome = await rolledBack(async (tx) => {
      const w = await world(tx);
      const visitor = (body: () => Promise<unknown>) => as(tx, 'app_api', null, body);
      return {
        // A member's id beside a hash: it names someone, so the write-time rule lets it by, and the
        // visitor policy refuses it (`user_id IS NULL`, 42501): the policy's own proof.
        withMember: await visitor(() =>
          tx`INSERT INTO help_article_votes (article_id, user_id, anon_device_hash, helpful)
             VALUES (${w.article}, ${w.A}, ${Buffer.alloc(32, 3)}, true)`.then(() => 'ok'),
        ),
        // No hash and no member: refused by the write-time rule's trigger (23514), which since 0207
        // runs before the policy; `withMember` above passes that rule and is refused by the policy.
        noHash: await visitor(() =>
          tx`INSERT INTO help_article_votes (article_id, helpful)
             VALUES (${w.article}, true)`.then(() => 'ok'),
        ),
        // Member A changing member B's vote touches no row, and B's answer stays.
        otherVote: await asMember(tx, w.A, () =>
          tx`UPDATE help_article_votes SET helpful = true WHERE user_id = ${w.B}`.then(
            (r) => r.count,
          ),
        ),
        // With no WHERE at all, so no read policy filters first: still only the member's own rows.
        bareUpdate: await asMember(tx, w.A, () =>
          tx`UPDATE help_article_votes SET helpful = true`.then((r) => r.count),
        ),
        bAnswer: await tx<{ helpful: boolean }[]>`
          SELECT helpful FROM help_article_votes WHERE user_id = ${w.B}`.then((r) => r[0]!.helpful),
      };
    });
    expect(outcome).toEqual({
      withMember: '42501',
      // Refused either way: since 0207 (P-0682) the vote's write-time rule (a member or a device)
      // is a BEFORE trigger, which runs before the visitor policy's check (42501 until then).
      noHash: '23514',
      otherVote: 0,
      bareUpdate: 0,
      bAnswer: false,
    });
  });

  test('the member API may update only the answer columns of a vote', async () => {
    const rows = await owner<{ column: string; ok: boolean }[]>`
      SELECT c AS column, has_column_privilege('app_api', 'help_article_votes', c, 'UPDATE') AS ok
        FROM unnest(ARRAY['helpful', 'opened_chat', 'user_id', 'article_id', 'anon_device_hash',
                          'created_at']) AS c`;
    expect(Object.fromEntries(rows.map((r) => [r.column, r.ok]))).toEqual({
      helpful: true,
      opened_chat: true,
      user_id: false,
      article_id: false,
      anon_device_hash: false,
      created_at: false,
    });
  });

  test('staff and jobs are unchanged: the admin API and the worker read every row', async () => {
    const counts = await rolledBack(async (tx) => {
      const w = await world(tx);
      const read = (role: string) =>
        as(tx, role, null, () =>
          tx<{ n: number }[]>`
            SELECT count(*)::int AS n FROM support_messages
             WHERE ticket_id IN (${w.ta}::uuid, ${w.tb}::uuid)`.then((r) => r[0]!.n),
        );
      return { admin: await read('app_admin_api'), worker: await read('app_worker') };
    });
    expect(counts).toEqual({ admin: 4, worker: 4 });
  });
});
