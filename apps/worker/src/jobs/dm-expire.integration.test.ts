import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { databaseTestsReady, locked, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import type { MemberEvents, MemberFrame } from '../realtime/member-events';
import { createDmExpire, expireDmRequests } from './dm-expire';

// dm.expire as app_worker (MOD-08-WRK-03; P-0441; TRX-245; GAP-MOD08-20) with a controlled clock.
// Runs are limited to this file's requests (the database is shared in CI).

const run = crypto.randomUUID().slice(0, 8);
/** The test clock; the fixtures are placed around it. */
const NOW = new Date('2027-02-01T12:00:00Z');
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();

/** A publisher double recording every frame; `fail` makes every publish count as failed. */
const recordingEvents = (fail = false) => {
  const frames: MemberFrame[] = [];
  let closed = 0;
  const events: MemberEvents = {
    publish: (batch) => {
      frames.push(...batch);
      return Promise.resolve(fail ? batch.length : 0);
    },
    close: () => {
      closed += 1;
    },
  };
  return { events, frames, closed: () => closed };
};

describe.skipIf(!databaseTestsReady)('DM request expiry job', () => {
  let db: Database;
  let n = 0;

  beforeAll(() => {
    db = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 3 });
  });
  afterAll(async () => {
    await locked(async () => {
      await db.db.execute(sql`DELETE FROM users WHERE email LIKE ${`mxw.${run}.%`}`);
    });
    await db.close();
  });

  const user = async () => {
    n += 1;
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`mxw.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`);
    return row!.id;
  };
  const request = async (status: string, expiresIn: number) => {
    const [a, b] = [await user(), await user()].sort();
    const [conversation] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${a}::uuid, ${b}::uuid, 'request')
      RETURNING id::text AS id`);
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note, status,
                               responded_at, expires_at)
      VALUES (${conversation!.id}::uuid, ${a}::uuid, ${b}::uuid, 'direct_spec', 'Hello there',
              ${status}::dm_status_t, ${status === 'accepted' ? sql`now()` : sql`NULL`},
              ${at(expiresIn)}::timestamptz)
      RETURNING id::text AS id`);
    return { id: row!.id, conversationId: conversation!.id, sender: a!, recipient: b! };
  };
  const requestState = async (id: string) => {
    const [row] = await db.db.execute<{
      status: string;
      state: string;
      closed_reason: string | null;
    }>(sql`
      SELECT d.status::text AS status, c.state::text AS state, c.closed_reason
        FROM dm_requests d JOIN conversations c ON c.id = d.conversation_id WHERE d.id = ${id}::uuid`);
    return row!;
  };

  test('pending and filtered requests past expires_at expire and close; the sender and both are told', async () => {
    const pending = await request('pending', -1);
    const filtered = await request('filtered', -1);
    const fresh = await request('pending', 60);
    const accepted = await request('accepted', -1);
    const { events, frames } = recordingEvents();
    expect(
      await expireDmRequests(db, {
        logger: recordingLogger(),
        now: NOW,
        events,
        onlyIds: [pending.id, filtered.id, fresh.id, accepted.id],
      }),
    ).toEqual({ expired: 2 });
    for (const r of [pending, filtered]) {
      expect(await requestState(r.id)).toEqual({
        status: 'expired',
        state: 'closed',
        closed_reason: 'expired',
      });
    }
    expect((await requestState(fresh.id)).status).toBe('pending');
    expect((await requestState(accepted.id)).status).toBe('accepted');
    const forPending = frames.filter(
      (f) => f.data.request_id === pending.id || f.data.conversation_id === pending.conversationId,
    );
    expect(forPending).toEqual([
      {
        userId: pending.sender,
        type: 'request.updated',
        data: { request_id: pending.id, status: 'expired' },
      },
      {
        userId: pending.sender,
        type: 'conversation.closed',
        data: { conversation_id: pending.conversationId, reason: 'expired' },
      },
      {
        userId: pending.recipient,
        type: 'conversation.closed',
        data: { conversation_id: pending.conversationId, reason: 'expired' },
      },
    ]);
  });

  test('a request whose conversation is already closed expires without a closed frame', async () => {
    const r = await request('pending', -1);
    await db.db.execute(sql`
      UPDATE conversations SET state = 'closed', closed_at = now(), closed_reason = 'blocked'
       WHERE id = ${r.conversationId}::uuid`);
    const logger = recordingLogger();
    const { events, frames } = recordingEvents(true);
    expect(await expireDmRequests(db, { logger, now: NOW, events, onlyIds: [r.id] })).toEqual({
      expired: 1,
    });
    expect(frames.map((f) => f.type)).toEqual(['request.updated']);
    expect(logger.lines.some((l) => l.message === 'request frames not published')).toBe(true);
    expect(await requestState(r.id)).toEqual({
      status: 'expired',
      state: 'closed',
      closed_reason: 'blocked',
    });
  });

  test('the job: one run with its own connection, closed after', async () => {
    const dms = recordingEvents();
    const dmLogger = recordingLogger();
    await createDmExpire({ events: () => dms.events, run: { onlyIds: [] } }).handle(
      {},
      { database: db, logger: dmLogger },
    );
    expect(dmLogger.lines.at(-1)).toMatchObject({
      message: 'dm request expiry run',
      fields: { expired: 0 },
    });
    expect(dms.closed()).toBe(1);
  });
});
