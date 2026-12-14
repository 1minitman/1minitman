import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createDatabase, type Database } from './client';
import { databaseReady, withRemoteConfigForTest, withSharedTablesLock } from './test-env';
import { withMemberTx, withWorkerTx, type Tx } from './transactions';

// Proves migration 0100_report_evidence_freeze.sql and its roles.sql lines (MOD-09-API-04, P-0486,
// TRX-278): MOD-09 rule 3's chat snapshot through freeze_report_messages() (only the named
// fields, the newest `reports.evidence_message_count`, the reporter's own conversations, also one
// the reporter has hidden), report_message_sender(), the actor guards, the grants, and rule 8's
// inactive `money.reports` seed. Members, conversations and reports are made by the worker and
// deleted at the end.
const urls = {
  owner: process.env.DATABASE_MIGRATION_URL,
  member: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

const sqlState = async (run: () => PromiseLike<unknown>) => {
  try {
    await run();
    return 'ok';
  } catch (error) {
    const failed = error as { code?: string; cause?: { code?: string } };
    return failed.code ?? failed.cause?.code ?? String(error);
  }
};

describe.skipIf(!ready)('migration 0100: report evidence freeze', () => {
  let member: Database;
  let worker: Database;
  const users: string[] = [];
  const person = () => {
    const id = crypto.randomUUID();
    users.push(id);
    return id;
  };
  /** Three new members, one test's own: a pair keeps one live conversation, so none is shared. */
  const people = async () => {
    const trio = [person(), person(), person()] as const;
    await withWorkerTx(worker, async (tx) => {
      for (const id of trio) {
        await tx.execute(sql`INSERT INTO users (id, email, first_name)
                             VALUES (${id}::uuid, ${`r0100-${id}@example.invalid`}, 'Synthetic')`);
      }
    });
    return trio;
  };

  /** A conversation of two members with messages a minute apart, oldest first. */
  const conversation = async (
    a: string,
    b: string,
    messages: { from: string; body: string; deleted?: boolean }[],
    options: { closed?: boolean } = {},
  ) => {
    // `conversations` keeps one live thread per pair, with user_a < user_b; a `match` thread needs
    // a match row, so these are Direct Spec threads.
    const id = crypto.randomUUID();
    const [low, high] = a < b ? [a, b] : [b, a];
    const ids: string[] = [];
    await withWorkerTx(worker, async (tx) => {
      await tx.execute(sql`INSERT INTO conversations (id, kind, user_a, user_b, state, closed_at, closed_reason)
                           VALUES (${id}::uuid, 'direct_spec', ${low}::uuid, ${high}::uuid,
                                   ${options.closed ? 'closed' : 'open'}::conversation_state_t,
                                   ${options.closed ? sql`now()` : sql`NULL`},
                                   ${options.closed ? 'unmatched' : null})`);
      await tx.execute(sql`INSERT INTO conversation_participants (conversation_id, user_id)
                           VALUES (${id}::uuid, ${a}::uuid), (${id}::uuid, ${b}::uuid)`);
      for (const [i, m] of messages.entries()) {
        const messageId = crypto.randomUUID();
        ids.push(messageId);
        await tx.execute(sql`
          INSERT INTO messages (conversation_id, id, created_at, sender_id, kind, body, deleted_at)
          VALUES (${id}::uuid, ${messageId}::uuid,
                  now() - make_interval(mins => ${messages.length - i}), ${m.from}::uuid, 'text',
                  ${m.body}, ${m.deleted ? sql`now()` : sql`NULL`})`);
      }
    });
    return { id, ids };
  };

  /** A report filed by `by` (as the worker; the member path is the API's). */
  const report = async (
    by: string,
    about: string,
    over: { includeMessages?: boolean; subjectType?: string; subjectId?: string | null } = {},
  ) => {
    const id = crypto.randomUUID();
    await withWorkerTx(worker, (tx) =>
      tx.execute(sql`
        INSERT INTO reports (id, reporter_id, reported_user_id, subject_type, subject_id, context,
                             reason_key, include_messages, severity, sla_due_at)
        VALUES (${id}::uuid, ${by}::uuid, ${about}::uuid, ${over.subjectType ?? 'user'}::report_subject_t,
                ${over.subjectId ?? null}::uuid, 'chat_actions', 'harass',
                ${over.includeMessages ?? true}, 5, now() + interval '1 hour')`),
    );
    return id;
  };

  const freeze = (as: string, reportId: string, actor = as) =>
    withMemberTx(member, as, (tx: Tx) =>
      tx.execute<{ frozen: number }>(
        sql`SELECT freeze_report_messages(${reportId}::uuid, ${actor}::uuid) AS frozen`,
      ),
    );

  const snapshotOf = async (reportId: string) =>
    owner<{ kind: string; conversation_id: string | null; snapshot: Record<string, unknown>[] }[]>`
      SELECT kind, conversation_id::text, snapshot FROM report_evidence WHERE report_id = ${reportId}`;

  beforeAll(async () => {
    member = createDatabase({ url: urls.member ?? '', surface: 'member', appEnv: 'local', max: 1 });
    worker = createDatabase({ url: urls.worker ?? '', surface: 'worker', appEnv: 'local', max: 1 });
  });

  afterAll(async () => {
    await withSharedTablesLock(async () => {
      // Reports first: a report about a person keeps the person (`reports` CHECK, GAP-MOD09-39).
      await worker.sql`DELETE FROM reports
                          WHERE reporter_id = ANY(${users}::uuid[]) OR reported_user_id = ANY(${users}::uuid[])`;
      await worker.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }, urls.worker);
    await member.close();
    await worker.close();
    await owner.end();
  }, 120_000);

  test('rule 3: the newest messages of the pair are frozen with the named fields only, oldest first', async () => {
    const [reporter, reported, stranger] = await people();
    const chat = await conversation(reporter, reported, [
      { from: reporter, body: 'one' },
      { from: reported, body: 'two' },
      { from: reported, body: 'three', deleted: true },
      { from: reporter, body: 'four' },
    ]);
    // Another conversation of the reported member, without the reporter: never read.
    await conversation(reported, stranger, [{ from: reported, body: 'not yours' }]);
    const id = await report(reporter, reported);
    await withRemoteConfigForTest({ 'reports.evidence_message_count': 3 }, async () => {
      expect([...(await freeze(reporter, id))]).toEqual([{ frozen: 3 }]);
    });
    const [row] = await snapshotOf(id);
    expect(row!.kind).toBe('message_snapshot');
    expect(row!.conversation_id).toBe(chat.id);
    expect(row!.snapshot.map((m) => [m.id, m.from, m.kind, m.body])).toEqual([
      [chat.ids[1], 'reported', 'text', 'two'],
      [chat.ids[2], 'reported', 'text', null],
      [chat.ids[3], 'reporter', 'text', 'four'],
    ]);
    for (const m of row!.snapshot) {
      expect(Object.keys(m).sort()).toEqual(['body', 'created_at', 'from', 'id', 'kind']);
    }
  });

  test('rule 3: a conversation the reporter has hidden (a block hides it) is still frozen', async () => {
    const [a, b] = [person(), person()];
    await withWorkerTx(worker, (tx) =>
      tx.execute(sql`INSERT INTO users (id, email, first_name)
                     VALUES (${a}::uuid, ${`r0100-${a}@example.invalid`}, 'Synthetic'),
                            (${b}::uuid, ${`r0100-${b}@example.invalid`}, 'Synthetic')`),
    );
    const chat = await conversation(a, b, [{ from: b, body: 'pay me' }]);
    await withWorkerTx(worker, (tx) =>
      tx.execute(sql`UPDATE conversation_participants SET hidden_at = now()
                      WHERE conversation_id = ${chat.id}::uuid`),
    );
    const id = await report(a, b);
    expect([...(await freeze(a, id))]).toEqual([{ frozen: 1 }]);
    expect((await snapshotOf(id))[0]!.snapshot.map((m) => m.body)).toEqual(['pay me']);
  });

  test('rule 3: a message subject freezes its own conversation; once only', async () => {
    const [reporter, reported, stranger] = await people();
    const first = await conversation(reporter, reported, [{ from: reported, body: 'first chat' }], {
      closed: true,
    });
    const second = await conversation(reporter, reported, [
      { from: reported, body: 'second chat' },
    ]);
    const id = await report(reporter, reported, {
      subjectType: 'message',
      subjectId: second.ids[0]!,
    });
    await freeze(reporter, id);
    const [row] = await snapshotOf(id);
    expect(row!.conversation_id).toBe(second.id);
    expect(row!.snapshot.map((m) => m.body)).toEqual(['second chat']);
    expect(first.id).not.toBe(second.id);
    expect(await sqlState(() => freeze(reporter, id))).toBe('55000');
  });

  test('rule 3: of the two conversations of a pair, a message report freezes only its own', async () => {
    const [reporter, reported] = await people();
    const older = await conversation(reporter, reported, [{ from: reported, body: 'older chat' }], {
      closed: true,
    });
    await conversation(reporter, reported, [{ from: reported, body: 'newer chat' }]);
    const id = await report(reporter, reported, {
      subjectType: 'message',
      subjectId: older.ids[0]!,
    });
    await freeze(reporter, id);
    const [row] = await snapshotOf(id);
    expect(row!.conversation_id).toBe(older.id);
    expect(row!.snapshot.map((m) => m.body)).toEqual(['older chat']);
  });

  test('rule 3: of the two conversations of a pair, a DM request report freezes only its own', async () => {
    const [reporter, reported] = await people();
    await conversation(reporter, reported, [{ from: reported, body: 'older chat' }], {
      closed: true,
    });
    const requested = await conversation(reporter, reported, [
      { from: reported, body: 'request chat' },
    ]);
    const request = crypto.randomUUID();
    await withWorkerTx(worker, (tx) =>
      tx.execute(sql`INSERT INTO dm_requests (id, conversation_id, sender_id, recipient_id, kind, note)
                     VALUES (${request}::uuid, ${requested.id}::uuid, ${reported}::uuid,
                             ${reporter}::uuid, 'direct_spec', 'hello')`),
    );
    const id = await report(reporter, reported, { subjectType: 'dm_request', subjectId: request });
    await freeze(reporter, id);
    const [row] = await snapshotOf(id);
    expect(row!.conversation_id).toBe(requested.id);
    expect(row!.snapshot.map((m) => m.body)).toEqual(['request chat']);
  });

  test('the guard: a member cannot freeze for another member, even the reporter of the report', async () => {
    const [reporter, reported, stranger] = await people();
    await conversation(reporter, reported, [{ from: reported, body: 'x' }]);
    const id = await report(reporter, reported);
    // The member context is the stranger; the actor named is the reporter.
    expect(await sqlState(() => freeze(stranger, id, reporter))).toBe('42501');
    expect([...(await snapshotOf(id))]).toEqual([]);
    expect([...(await freeze(reporter, id))]).toEqual([{ frozen: 1 }]);
  });

  test('the guard: only the reporter, as themselves, for a report that asked for messages', async () => {
    const [reporter, reported, stranger] = await people();
    await conversation(reporter, reported, [{ from: reported, body: 'x' }]);
    const id = await report(reporter, reported);
    expect(await sqlState(() => freeze(reporter, id, stranger))).toBe('42501');
    expect(await sqlState(() => freeze(stranger, id))).toBe('42501');
    const unasked = await report(reporter, reported, { includeMessages: false });
    expect(await sqlState(() => freeze(reporter, unasked))).toBe('22023');
    expect(await sqlState(() => freeze(reporter, crypto.randomUUID()))).toBe('P0002');
    // A message of a conversation the reporter is not in: nothing to read, nothing frozen.
    const other = await conversation(reported, stranger, [{ from: reported, body: 'not yours' }]);
    const foreign = await report(reporter, reported, {
      subjectType: 'message',
      subjectId: other.ids[0]!,
    });
    expect(await sqlState(() => freeze(reporter, foreign))).toBe('P0002');
    expect([...(await snapshotOf(foreign))]).toEqual([]);
  });

  test('the guard: a conversation of the pair the reporter no longer takes part in is not read', async () => {
    const [reporter, reported] = await people();
    const chat = await conversation(reporter, reported, [{ from: reported, body: 'not readable' }]);
    await withWorkerTx(worker, (tx) =>
      tx.execute(sql`DELETE FROM conversation_participants
                      WHERE conversation_id = ${chat.id}::uuid AND user_id = ${reporter}::uuid`),
    );
    const id = await report(reporter, reported);
    expect(await sqlState(() => freeze(reporter, id))).toBe('P0002');
    expect([...(await snapshotOf(id))]).toEqual([]);
  });

  test('report_message_sender: the sender for a participant, also of a hidden conversation; null otherwise', async () => {
    const [reporter, reported, stranger] = await people();
    const chat = await conversation(reporter, reported, [{ from: reported, body: 'hi' }]);
    await withWorkerTx(worker, (tx) =>
      tx.execute(sql`UPDATE conversation_participants SET hidden_at = now()
                      WHERE conversation_id = ${chat.id}::uuid AND user_id = ${reporter}::uuid`),
    );
    const sender = (as: string, message: string, actor = as) =>
      withMemberTx(member, as, (tx: Tx) =>
        tx.execute<{ s: string | null }>(
          sql`SELECT report_message_sender(${message}::uuid, ${actor}::uuid)::text AS s`,
        ),
      );
    expect([...(await sender(reporter, chat.ids[0]!))]).toEqual([{ s: reported }]);
    expect([...(await sender(stranger, chat.ids[0]!))]).toEqual([{ s: null }]);
    expect(await sqlState(() => sender(reporter, chat.ids[0]!, stranger))).toBe('42501');
  });

  test('the member API can run both functions and cannot read evidence', async () => {
    const [reporter, reported, stranger] = await people();
    const grants = await owner<{ fn: string; role: string; granted: boolean }[]>`
      SELECT f.fn, r.role, has_function_privilege(r.role, f.fn, 'EXECUTE') AS granted
        FROM (VALUES ('freeze_report_messages(uuid, uuid)'), ('report_message_sender(uuid, uuid)')) f(fn)
        CROSS JOIN (VALUES ('app_api'), ('app_admin_api'), ('app_worker')) r(role)`;
    expect(
      grants
        .filter((g) => g.granted)
        .map((g) => `${g.fn.split('(')[0]}:${g.role}`)
        .sort(),
    ).toEqual(['freeze_report_messages:app_api', 'report_message_sender:app_api']);
    expect(
      await sqlState(() =>
        withMemberTx(member, reporter, (tx: Tx) =>
          tx.execute(sql`SELECT snapshot FROM report_evidence LIMIT 1`),
        ),
      ),
    ).toBe('42501');
  });

  test('rule 8: the money.reports rule is seeded inactive, velocity with auto_restrict on reports', async () => {
    const [rule] = await owner<Record<string, unknown>[]>`
      SELECT kind::text AS kind, action::text AS action, applies_to, is_active, threshold
        FROM abuse_rules WHERE key = 'money.reports'`;
    expect(rule).toEqual({
      kind: 'velocity',
      action: 'auto_restrict',
      applies_to: ['report'],
      is_active: false,
      threshold: { window_seconds: 2592000, count: 3 },
    });
  });
});
