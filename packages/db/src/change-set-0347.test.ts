import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0347_admin_queue_changed_notify.sql (P-1248, TRX-1022): a new review case, and a
// prompt answer that enters review, are announced on `admin_queue_changed` as the queue and the
// member's country with a random id, and nothing else; at commit only; and a prompt answer that
// does not enter review (approved, removed, or a status that does not change) says nothing.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const listener = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const CHANNEL = 'admin_queue_changed';

type Heard = { kind: string; country: string | null; n: string };
const heard: Heard[] = [];
const users: string[] = [];
const cases: string[] = [];

afterAll(async () => {
  if (ready) {
    if (cases.length > 0) await owner`DELETE FROM moderation_cases WHERE id = ANY(${cases})`;
    if (users.length > 0) await owner`DELETE FROM users WHERE id = ANY(${users})`;
  }
  await listener.end();
  await owner.end();
});

/** What arrived after `before` notifications, once `count` have, or within `ms`. */
const next = async (before: number, count: number, ms = 2_000) => {
  const deadline = Date.now() + ms;
  while (heard.length < before + count && Date.now() < deadline) await Bun.sleep(20);
  return heard.slice(before);
};

const member = async (country: string | null) => {
  const [row] = await owner<{ id: string }[]>`
    INSERT INTO users (email, first_name, status, country)
    VALUES (${`p1248-${randomUUID()}@example.test`}, 'Synthetic', 'active', ${country})
    RETURNING id`;
  users.push(row!.id);
  return row!.id;
};

const reviewCase = (kind: string, country: string | null) => owner<{ id: string }[]>`
  INSERT INTO moderation_cases (kind, source_table, source_id, country, sla_due_at)
  VALUES (${kind}::case_kind_t, 'reports', ${randomUUID()}, ${country}, now() + interval '1 hour')
  RETURNING id`;

describe.skipIf(!ready)('0347 · review queues announced on admin_queue_changed (P-1248)', () => {
  test('setup: listening', async () => {
    await listener.listen(CHANNEL, (payload) => heard.push(JSON.parse(payload) as Heard));
  });

  test('a new case: its queue and country, and a random id; nothing else', async () => {
    const before = heard.length;
    const [row] = await reviewCase('report', 'NG');
    cases.push(row!.id);
    const [got] = await next(before, 1);
    expect(Object.keys(got!).sort()).toEqual(['country', 'kind', 'n']);
    expect(got!.kind).toBe('report');
    expect(got!.country).toBe('NG');
    expect(got!.n).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(got)).not.toContain(row!.id);
    // Another case, no country: its own id, a null country.
    const [other] = await reviewCase('media_review', null);
    cases.push(other!.id);
    const [second] = await next(before + 1, 1);
    expect(second).toMatchObject({ kind: 'media_review', country: null });
    expect(second!.n).not.toBe(got!.n);
  });

  test('a case written in a transaction that rolls back is never announced', async () => {
    const before = heard.length;
    await owner
      .begin(async (tx) => {
        await tx`
          INSERT INTO moderation_cases (kind, source_table, source_id, country, sla_due_at)
          VALUES ('payment_risk', 'reports', ${randomUUID()}, 'NG', now() + interval '1 hour')`;
        throw new Error('roll back');
      })
      .catch(() => undefined);
    expect(await next(before, 1, 500)).toEqual([]);
  });

  test('a prompt answer: written pending, or moved to flagged, announces the prompts queue and the member’s country', async () => {
    const user = await member('GH');
    const before = heard.length;
    const [answer] = await owner<{ id: string }[]>`
      INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer)
      VALUES (${user}, (SELECT min(id) FROM prompts), 1, 'text', 'Synthetic')
      RETURNING id`;
    expect(await next(before, 1)).toMatchObject([{ kind: 'prompts', country: 'GH' }]);

    // Approved: leaves review, nothing said. Back to flagged: enters again.
    const approved = heard.length;
    await owner`UPDATE prompt_answers SET moderation_status = 'approved' WHERE id = ${answer!.id}`;
    expect(await next(approved, 1, 500)).toEqual([]);
    await owner`UPDATE prompt_answers SET moderation_status = 'flagged' WHERE id = ${answer!.id}`;
    expect(await next(approved, 1)).toMatchObject([{ kind: 'prompts', country: 'GH' }]);

    // Flagged to pending is still in review, but it moved: announced. Another column alone is not.
    const moved = heard.length;
    await owner`UPDATE prompt_answers SET moderation_status = 'pending' WHERE id = ${answer!.id}`;
    expect(await next(moved, 1)).toMatchObject([{ kind: 'prompts' }]);
    const other = heard.length;
    await owner`UPDATE prompt_answers SET text_answer = 'Synthetic two' WHERE id = ${answer!.id}`;
    expect(await next(other, 1, 500)).toEqual([]);

    // A removed answer is not in review, whatever its status.
    const removed = heard.length;
    await owner`
      INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer, removed_at, removed_by_kind)
      VALUES (${user}, (SELECT min(id) + 1 FROM prompts), 2, 'text', 'Synthetic', now(), 'member')`;
    expect(await next(removed, 1, 500)).toEqual([]);
  });

  test('the functions are SECURITY DEFINER with a fixed search_path, and not callable by PUBLIC', async () => {
    const rows = await owner<
      { name: string; definer: boolean; config: string[] | null; public: boolean }[]
    >`
      SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('public', p.oid, 'EXECUTE') AS public
        FROM pg_proc p
       WHERE p.proname IN ('moderation_cases_announce', 'prompt_answers_announce')
       ORDER BY 1`;
    expect(rows.map((r) => r.name)).toEqual([
      'moderation_cases_announce',
      'prompt_answers_announce',
    ]);
    for (const row of rows) {
      expect(row.definer).toBe(true);
      expect(row.config).toEqual(['search_path=public, pg_temp']);
      expect(row.public).toBe(false);
    }
  });
});
