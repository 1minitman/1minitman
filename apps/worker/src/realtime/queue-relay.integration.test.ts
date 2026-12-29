import { afterAll, describe, expect, test } from 'bun:test';
import { listenForQueueChanges, type QueueChangeListener } from '@1minitman/db';
import { RedisClient } from 'bun';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { migrationUrl, queueUrl, workerUrl } from '../platform/test-database';
import { createQueueRelay, RELAYED_QUEUES, type QueueRelayOutcome } from './queue-relay';

// P-1248 (TRX-1022): end to end on the database and Redis. A review case written through the
// worker's login, and a prompt answer entering review, reach the relay through migration 0347's
// trigger and the listener on the queue login's direct connection, and the relay claims each once
// in Redis and publishes the API's `queue.counts`. The publish is recorded, not read back from
// `ch:admin:all`, which every suite on the machine shares; NOTIFY itself is per database, so only
// this run's rows are heard.

const redisUrl = process.env.REDIS_URL;
const ready = Boolean(workerUrl && queueUrl && migrationUrl && redisUrl);

const worker = postgres(workerUrl ?? '', { max: 1, onnotice: () => {} });
const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
const redis = ready ? new RedisClient(redisUrl!) : null;
const cases: string[] = [];
const users: string[] = [];
let listener: QueueChangeListener | undefined;

const published: { message: Record<string, unknown> }[] = [];
const outcomes: QueueRelayOutcome[] = [];

afterAll(async () => {
  await listener?.close();
  if (ready) {
    if (cases.length > 0) await owner`DELETE FROM moderation_cases WHERE id = ANY(${cases})`;
    if (users.length > 0) await owner`DELETE FROM users WHERE id = ANY(${users})`;
  }
  redis?.close();
  await worker.end();
  await owner.end();
});

const settle = async (count: number, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (outcomes.length < count && Date.now() < deadline) await Bun.sleep(20);
};

describe.skipIf(!ready)('new review cases reach the admin stream (P-1248)', () => {
  test('setup: listening on the queue login, relaying through Redis', async () => {
    const relay = createQueueRelay({
      send: (command, args) => redis!.send(command, args),
      publish: (channel, message) => {
        published.push({ message: JSON.parse(message) as Record<string, unknown> });
        return Promise.resolve(1);
      },
    });
    let listens = 0;
    listener = await listenForQueueChanges({
      url: queueUrl!,
      onListen: () => {
        listens += 1;
      },
      onPayload: (payload) => {
        void relay.relay(payload).then((outcome) => outcomes.push(outcome));
      },
    });
    expect(listens).toBe(1);
  });

  test('a case of each relayed queue, written by the worker: one queue.counts each, scoped', async () => {
    const kinds = Object.keys(RELAYED_QUEUES).filter((kind) => kind !== 'prompts');
    for (const kind of kinds) {
      const [row] = await worker<{ id: string }[]>`
        INSERT INTO moderation_cases (kind, source_table, source_id, country, sla_due_at)
        VALUES (${kind}::case_kind_t, 'reports', ${randomUUID()}, 'NG', now() + interval '1 hour')
        RETURNING id`;
      cases.push(row!.id);
    }
    await settle(kinds.length);
    expect(outcomes).toEqual(kinds.map(() => 'published'));
    expect(published.map((p) => p.message.data)).toEqual(kinds.map((kind) => ({ queue: kind })));
    for (const [i, kind] of kinds.entries()) {
      expect(published[i]!.message).toMatchObject({
        type: 'queue.counts',
        permission: RELAYED_QUEUES[kind]!.permission,
        scope: { rule: RELAYED_QUEUES[kind]!.rule, queue: kind, country: 'NG' },
      });
    }
  });

  test('a prompt answer entering review: the prompts queue', async () => {
    const before = outcomes.length;
    const [user] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, country)
      VALUES (${`p1248-${randomUUID()}@example.test`}, 'Synthetic', 'active', 'GH')
      RETURNING id`;
    users.push(user!.id);
    await owner`
      INSERT INTO prompt_answers (user_id, prompt_id, position, kind, text_answer)
      VALUES (${user!.id}, (SELECT min(id) FROM prompts), 1, 'text', 'Synthetic')`;
    await settle(before + 1);
    expect(outcomes.slice(before)).toEqual(['published']);
    expect(published.at(-1)!.message).toMatchObject({
      permission: 'media.moderate',
      scope: { rule: 'review', queue: 'prompts', country: 'GH' },
    });
  });

  test('a queue with no page is heard and left', async () => {
    const before = outcomes.length;
    const sent = published.length;
    const [row] = await worker<{ id: string }[]>`
      INSERT INTO moderation_cases (kind, source_table, source_id, country, sla_due_at)
      VALUES ('appeal', 'reports', ${randomUUID()}, 'NG', now() + interval '1 hour')
      RETURNING id`;
    cases.push(row!.id);
    await settle(before + 1);
    expect(outcomes.slice(before)).toEqual(['unrelayed']);
    expect(published).toHaveLength(sent);
  });
});
