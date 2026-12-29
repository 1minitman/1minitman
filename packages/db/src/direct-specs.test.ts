import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import {
  acceptDmRequest,
  declineDmRequest,
  sendDirectSpec,
  type SendDirectSpecInput,
} from './direct-specs';
import { MessagingGuardError } from './messaging';
import { databaseReady, setMemberRoleForTest, withSharedTablesLock } from './test-env';
import { withMemberTx } from './transactions';

// MOD-08-API-08 (P-0452, TRX-264): migration 0089's send_direct_spec(), accept_dm_request() and
// decline_dm_request() through their wrappers, as the member API (app_api with the member
// context). Fixtures and reads use the worker login, which bypasses row-level security. Every
// member is synthetic and made here; the rows go in afterAll.

const urls = { api: process.env.DATABASE_URL, worker: process.env.WORKER_DATABASE_URL };
const ready = databaseReady(urls);

describe.skipIf(!ready)('Direct Specs and DM request answers (migration 0089)', () => {
  let member: Database;
  let worker: Database;
  const made: string[] = [];

  beforeAll(() => {
    member = createDatabase({ url: urls.api!, surface: 'member', appEnv: 'local', max: 2 });
    worker = createDatabase({ url: urls.worker!, surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await withSharedTablesLock(
      () => worker.db.execute(sql`DELETE FROM users WHERE id IN ${made}`),
      urls.worker,
    );
    await member.close();
    await worker.close();
  });

  const newMember = async (country = 'NG') => {
    const [row] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, country, role, is_verified, verified_at)
      VALUES (${`mod08-ds-${randomUUID()}@example.test`}, 'Synthetic', 'active', 10, ${country},
              'SUPER', true, now())
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Ds${made.length}x`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    made.push(row!.id);
    return row!.id;
  };
  const input = (sender: string, target: string, over: Partial<SendDirectSpecInput> = {}) => ({
    senderId: sender,
    targetId: target,
    note: 'Your hiking photo made me smile.',
    promptAnswerId: null,
    spamScore: null,
    filtered: false,
    weekLimit: 20,
    abroadLimit: 2,
    expiryDays: 14,
    ...over,
  });
  const send = (sender: string, target: string, over: Partial<SendDirectSpecInput> = {}) =>
    withMemberTx(member, sender, (tx) => sendDirectSpec(tx, input(sender, target, over)));
  const accept = (memberId: string, requestId: string, slotLimit: number | null = 20) =>
    withMemberTx(member, memberId, (tx) => acceptDmRequest(tx, { requestId, memberId, slotLimit }));
  const decline = (memberId: string, requestId: string) =>
    withMemberTx(member, memberId, (tx) => declineDmRequest(tx, { requestId, memberId }));
  const one = async <T>(query: Promise<T[]>) => (await query)[0];

  test('a Direct Spec writes the request, its conversation and both participant rows', async () => {
    const [a, b] = [await newMember('NG'), await newMember('GH')];
    const sent = await send(a, b, { expiryDays: 3 });
    expect(sent).toMatchObject({ ok: true, status: 'pending', isCrossBorder: true });
    if (!sent.ok) return;
    const days = (sent.expiresAt.getTime() - sent.createdAt.getTime()) / 86_400_000;
    expect(Math.round(days)).toBe(3);
    expect(
      await one(
        worker.db.execute(sql`
          SELECT c.kind::text AS kind, c.state::text AS state,
                 (SELECT count(*)::int FROM conversation_participants p
                   WHERE p.conversation_id = c.id AND NOT p.holds_slot) AS participants,
                 d.sender_id::text AS sender, d.recipient_id::text AS recipient, d.spam_score
            FROM dm_requests d JOIN conversations c ON c.id = d.conversation_id
           WHERE d.id = ${sent.id}::uuid`),
      ),
    ).toEqual({
      kind: 'direct_spec',
      state: 'request',
      participants: 2,
      sender: a,
      recipient: b,
      spam_score: null,
    });
    // One pending request per sender and recipient, one live thread per pair, either way round.
    expect(await send(a, b)).toEqual({ ok: false, refusal: 'conversation_exists' });
    expect(await send(b, a)).toEqual({ ok: false, refusal: 'conversation_exists' });
    // A filtered request is written filtered.
    const c = await newMember();
    expect(await send(a, c, { filtered: true, spamScore: 0.9 })).toMatchObject({
      ok: true,
      status: 'filtered',
      isCrossBorder: false,
    });
  });

  test('a target the sender cannot reach is one answer: blocked either way, hidden, not active, or self', async () => {
    const a = await newMember();
    const [blocker, blocked, hidden, gone] = [
      await newMember(),
      await newMember(),
      await newMember(),
      await newMember(),
    ];
    await worker.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${blocker}::uuid, ${a}::uuid, 'spec_profile'), (${a}::uuid, ${blocked}::uuid, 'spec_profile')`);
    await worker.db.execute(
      sql`UPDATE profiles SET is_hidden = true, hidden_reason = 'suspended' WHERE user_id = ${hidden}::uuid`,
    );
    await worker.db.execute(sql`UPDATE users SET status = 'suspended' WHERE id = ${gone}::uuid`);
    for (const target of [blocker, blocked, hidden, gone, a]) {
      expect(await send(a, target)).toEqual({ ok: false, refusal: 'unreachable' });
    }
  });

  test('a restriction from Direct Specs refuses; a prompt answer must be the target’s, approved', async () => {
    const [a, b, c] = [await newMember(), await newMember(), await newMember()];
    const [prompt] = await worker.db.execute<{ id: number }>(
      sql`SELECT min(id) AS id FROM prompts`,
    );
    const answer = async (owner: string, status: string) => {
      const [row] = await worker.db.execute<{ id: string }>(sql`
        INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer, moderation_status)
        VALUES (${owner}::uuid, ${prompt!.id}, 1, 'text', 'A sunny day', ${status}::moderation_status_t)
        RETURNING id::text AS id`);
      return row!.id;
    };
    expect(await send(a, b, { promptAnswerId: await answer(c, 'approved') })).toEqual({
      ok: false,
      refusal: 'prompt_answer_not_found',
    });
    expect(await send(a, b, { promptAnswerId: await answer(b, 'approved') })).toMatchObject({
      ok: true,
    });
    await worker.db.execute(sql`
      INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code)
      VALUES (${c}::uuid, 'restricted', '{direct_specs}', 'moderator', 'test')`);
    expect(await send(c, a)).toEqual({ ok: false, refusal: 'restricted' });
  });

  test('the week’s quota counts this ISO week; abroad, the first 7 days of Gold have their own', async () => {
    const a = await newMember('NG');
    const targets = [await newMember('NG'), await newMember('NG'), await newMember('NG')];
    expect(await send(a, targets[0]!, { weekLimit: 2 })).toMatchObject({ ok: true });
    expect(await send(a, targets[1]!, { weekLimit: 2 })).toMatchObject({ ok: true });
    expect(await send(a, targets[2]!, { weekLimit: 2 })).toEqual({
      ok: false,
      refusal: 'week_limit',
      used: 2,
    });
    expect(await send(a, targets[2]!, { weekLimit: null })).toMatchObject({ ok: true });

    const gold = await newMember('NG');
    // role_history is written only by the entitlement service (0115): the owner helper adds the row.
    await setMemberRoleForTest(gold, {
      role: 'SUPER',
      plan: 'gold',
      history: { reason: 'subscription' },
    });
    const [abroad1, abroad2, home] = [
      await newMember('GH'),
      await newMember('KE'),
      await newMember('NG'),
    ];
    expect(await send(gold, abroad1, { abroadLimit: 1 })).toMatchObject({
      ok: true,
      isCrossBorder: true,
    });
    expect(await send(gold, abroad2, { abroadLimit: 1 })).toEqual({
      ok: false,
      refusal: 'abroad_limit',
      used: 1,
    });
    expect(await send(gold, home, { abroadLimit: 1 })).toMatchObject({ ok: true });
    // Gold for more than 7 days: no abroad limit (a member whose move to gold is 8 days old).
    const veteran = await newMember('NG');
    await setMemberRoleForTest(veteran, {
      role: 'SUPER',
      plan: 'gold',
      history: { reason: 'subscription', createdAt: new Date(Date.now() - 8 * 86_400_000) },
    });
    expect(await send(veteran, abroad1, { abroadLimit: 1 })).toMatchObject({ ok: true });
    expect(await send(veteran, abroad2, { abroadLimit: 1 })).toMatchObject({ ok: true });
  });

  test('reviewer: a lifted restriction, last week’s requests and domestic ones do not count; a prompt answer must be approved', async () => {
    // (1) A lifted restriction no longer refuses.
    const [r, rt] = [await newMember(), await newMember()];
    await worker.db.execute(sql`
      INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code, lifted_at)
      VALUES (${r}::uuid, 'restricted', '{direct_specs}', 'moderator', 'test', now())`);
    expect(await send(r, rt)).toMatchObject({ ok: true });
    // (2) Requests made before this Monday 00:00 UTC are outside the week.
    const w = await newMember();
    const [w1, w2, w3] = [await newMember(), await newMember(), await newMember()];
    const first = await send(w, w1, { weekLimit: 2 });
    const second = await send(w, w2, { weekLimit: 2 });
    if (!first.ok || !second.ok) throw new Error('send failed');
    await worker.db.execute(sql`
      UPDATE dm_requests
         SET created_at = (date_trunc('week', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '1 second'
       WHERE id IN (${first.id}::uuid, ${second.id}::uuid)`);
    expect(await send(w, w3, { weekLimit: 2 })).toMatchObject({ ok: true });
    // (3) Domestic requests do not count toward the first-week abroad limit.
    const g = await newMember('NG');
    await setMemberRoleForTest(g, {
      role: 'SUPER',
      plan: 'gold',
      history: { reason: 'subscription' },
    });
    expect(await send(g, await newMember('NG'), { abroadLimit: 1 })).toMatchObject({ ok: true });
    expect(await send(g, await newMember('NG'), { abroadLimit: 1 })).toMatchObject({ ok: true });
    expect(await send(g, await newMember('GH'), { abroadLimit: 1 })).toMatchObject({
      ok: true,
      isCrossBorder: true,
    });
    // (4) A prompt answer still pending, rejected or removed is not one to reply to.
    const [p, target] = [await newMember(), await newMember()];
    // Three prompts: a member answers each prompt once (uq_prompt_once).
    const prompts = await worker.db.execute<{ id: number }>(
      sql`SELECT id FROM prompts ORDER BY id LIMIT 3`,
    );
    for (const [position, status, removed] of [
      [1, 'pending', false],
      [2, 'rejected', false],
      [3, 'approved', true],
    ] as const) {
      const [answer] = await worker.db.execute<{ id: string }>(sql`
        INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer, moderation_status, removed_at)
        VALUES (${target}::uuid, ${prompts[position - 1]!.id}, ${position}, 'text', 'A sunny day',
                ${status}::moderation_status_t, ${removed ? sql`now()` : null})
        RETURNING id::text AS id`);
      expect(await send(p, target, { promptAnswerId: answer!.id })).toEqual({
        ok: false,
        refusal: 'prompt_answer_not_found',
      });
    }
  });

  test('accept: the recipient only, once; it opens the chat and takes the recipient’s slot', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const sent = await send(a, b);
    if (!sent.ok) throw new Error('send failed');
    expect(await accept(a, sent.id)).toEqual({ ok: false, refusal: 'not_found' });
    expect(await accept(b, sent.id, 0)).toEqual({ ok: false, refusal: 'conversation_limit' });
    expect(await accept(b, sent.id)).toEqual({ ok: true, conversationId: sent.conversationId });
    expect(
      await one(
        worker.db.execute(sql`
          SELECT c.state::text AS state, c.opened_via, d.status::text AS status,
                 d.responded_at IS NOT NULL AS responded,
                 (SELECT holds_slot FROM conversation_participants
                   WHERE conversation_id = c.id AND user_id = ${b}::uuid) AS slot
            FROM dm_requests d JOIN conversations c ON c.id = d.conversation_id
           WHERE d.id = ${sent.id}::uuid`),
      ),
    ).toEqual({
      state: 'open',
      opened_via: 'dm_accepted',
      status: 'accepted',
      responded: true,
      slot: true,
    });
    expect(await accept(b, sent.id)).toEqual({ ok: false, refusal: 'not_pending' });
  });

  test('a filtered request can be accepted; an expired one or one across a block cannot', async () => {
    const [a, b, c, d] = [
      await newMember(),
      await newMember(),
      await newMember(),
      await newMember(),
    ];
    const filtered = await send(a, b, { filtered: true });
    const expired = await send(a, c);
    const blocked = await send(a, d);
    if (!filtered.ok || !expired.ok || !blocked.ok) throw new Error('send failed');
    expect(await accept(b, filtered.id)).toMatchObject({ ok: true });
    await worker.db.execute(
      sql`UPDATE dm_requests SET expires_at = now() - interval '1 minute' WHERE id = ${expired.id}::uuid`,
    );
    expect(await accept(c, expired.id)).toEqual({ ok: false, refusal: 'not_pending' });
    await worker.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${a}::uuid, ${d}::uuid, 'dm_thread')`);
    expect(await accept(d, blocked.id)).toEqual({ ok: false, refusal: 'not_pending' });
    expect(await decline(d, blocked.id)).toEqual({ ok: false, refusal: 'not_pending' });
  });

  test('decline: the recipient only, once; the conversation closes declined', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const sent = await send(a, b);
    if (!sent.ok) throw new Error('send failed');
    expect(await decline(a, sent.id)).toEqual({ ok: false, refusal: 'not_found' });
    expect(await decline(b, sent.id)).toEqual({ ok: true, conversationId: sent.conversationId });
    expect(
      await one(
        worker.db.execute(sql`
          SELECT c.state::text AS state, c.closed_reason, d.status::text AS status
            FROM dm_requests d JOIN conversations c ON c.id = d.conversation_id
           WHERE d.id = ${sent.id}::uuid`),
      ),
    ).toEqual({ state: 'closed', closed_reason: 'declined', status: 'declined' });
    expect(await decline(b, sent.id)).toEqual({ ok: false, refusal: 'not_pending' });
    // A declined pair may write again: the thread is closed and nothing is pending.
    expect(await send(a, b)).toMatchObject({ ok: true });
  });

  test('no member insert: a request is written only through send_direct_spec', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const sent = await send(a, b);
    if (!sent.ok) throw new Error('send failed');
    await decline(b, sent.id);
    // A closed conversation the pair shares: a direct insert would skip every check.
    let code = 'allowed';
    try {
      await withMemberTx(member, a, (tx) =>
        tx.execute(sql`
          INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note)
          VALUES (${sent.conversationId}::uuid, ${a}::uuid, ${b}::uuid, 'direct_spec', 'again')`),
      );
    } catch (error) {
      for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
        const c = (e as { code?: unknown }).code;
        if (typeof c === 'string') code = c;
      }
    }
    expect(code).toBe('42501');
    expect(
      await one(
        worker.db.execute(sql`
          SELECT has_table_privilege('app_api', 'dm_requests', 'INSERT') AS table_insert,
                 has_column_privilege('app_api', 'dm_requests', 'note', 'INSERT') AS note_insert,
                 EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'dm_requests'
                          AND policyname = 'dm_requests_send') AS policy`),
      ),
    ).toEqual({ table_insert: false, note_insert: false, policy: false });
  });

  test('the actor guard: a member acts only as itself', async () => {
    const [a, b] = [await newMember(), await newMember()];
    const sent = await send(a, b);
    if (!sent.ok) throw new Error('send failed');
    await expect(
      withMemberTx(member, a, (tx) => sendDirectSpec(tx, input(b, a))),
    ).rejects.toBeInstanceOf(MessagingGuardError);
    await expect(
      withMemberTx(member, a, (tx) =>
        acceptDmRequest(tx, { requestId: sent.id, memberId: b, slotLimit: 20 }),
      ),
    ).rejects.toBeInstanceOf(MessagingGuardError);
    await expect(
      withMemberTx(member, a, (tx) => declineDmRequest(tx, { requestId: sent.id, memberId: b })),
    ).rejects.toBeInstanceOf(MessagingGuardError);
    // With no member context, the member login is refused.
    await expect(
      member.db.transaction((tx) => sendDirectSpec(tx, input(a, b))),
    ).rejects.toBeInstanceOf(MessagingGuardError);
  });

  // P-1069 (TRX-845; P-1068 survey): the caps are counted under the per-sender `dm.send` lock
  // (0089:71). Two sends on two connections at once, with one left: exactly one is written.
  // Each send waits, inside its open transaction, until every racer holds a connection, so the
  // calls truly overlap (a cold second connection would otherwise let the first finish alone).
  const sendTogether = (
    sends: { sender: string; target: string; over: Partial<SendDirectSpecInput> }[],
  ) => {
    let waiting = sends.length;
    let go!: () => void;
    const all = new Promise<void>((resolve) => (go = resolve));
    return Promise.all(
      sends.map(({ sender, target, over }) =>
        withMemberTx(member, sender, async (tx) => {
          await tx.execute(sql`SELECT 1`);
          waiting -= 1;
          if (waiting === 0) go();
          await all;
          return sendDirectSpec(tx, input(sender, target, over));
        }),
      ),
    );
  };
  const outcome = (sent: Awaited<ReturnType<typeof send>>) => (sent.ok ? 'sent' : sent.refusal);
  const sentBy = async (sender: string, crossBorder?: boolean) =>
    (await one(
      worker.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM dm_requests
         WHERE sender_id = ${sender}::uuid AND kind = 'direct_spec'
           AND (${crossBorder ?? null}::boolean IS NULL OR is_cross_border = ${crossBorder ?? null}::boolean)`),
    ))!.n;

  test('the week’s cap under a race: two sends at once with one left, one sent and one week_limit (P-1069)', async () => {
    const sender = await newMember('NG');
    const [first, x, y] = [await newMember('NG'), await newMember('NG'), await newMember('NG')];
    expect(await send(sender, first, { weekLimit: 2 })).toMatchObject({ ok: true });
    const raced = await sendTogether([
      { sender, target: x, over: { weekLimit: 2 } },
      { sender, target: y, over: { weekLimit: 2 } },
    ]);
    expect({
      outcomes: raced.map(outcome).sort(),
      used: raced.find((r) => !r.ok),
      count: await sentBy(sender),
    }).toEqual({
      outcomes: ['sent', 'week_limit'],
      used: { ok: false, refusal: 'week_limit', used: 2 },
      count: 2,
    });
  });

  test('the abroad cap of a new Gold plan under a race: two sends abroad at once with one left, one sent and one abroad_limit (P-1069)', async () => {
    const gold = await newMember('NG');
    await setMemberRoleForTest(gold, {
      role: 'SUPER',
      plan: 'gold',
      history: { reason: 'subscription' },
    });
    const [ghana, kenya] = [await newMember('GH'), await newMember('KE')];
    const raced = await sendTogether([
      { sender: gold, target: ghana, over: { weekLimit: null, abroadLimit: 1 } },
      { sender: gold, target: kenya, over: { weekLimit: null, abroadLimit: 1 } },
    ]);
    expect({
      outcomes: raced.map(outcome).sort(),
      used: raced.find((r) => !r.ok),
      abroad: await sentBy(gold, true),
    }).toEqual({
      outcomes: ['abroad_limit', 'sent'],
      used: { ok: false, refusal: 'abroad_limit', used: 1 },
      abroad: 1,
    });
  });
});
