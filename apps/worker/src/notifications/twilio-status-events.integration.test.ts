import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, recordOtpSend, withWorkerTx, type Database } from '@1minitman/db';
import { createRecordingSenders } from '@1minitman/messaging';
import postgres from 'postgres';
import { createNotificationsDeliver } from '../jobs/notifications-deliver';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  decideTwilioStatus,
  processTwilioStatusEvents,
  takeTwilioStatusEvent,
} from './twilio-status-events';

// P-1490 (TRX-1265; GAP-MOD18-12): Twilio status callbacks, stored as the API's
// `/webhooks/twilio-status` stores them, become the one-time codes' delivery outcomes, run as
// app_worker. The step takes only this file's rows (`onlyIds`, P-1461). Every number is synthetic
// and none is stored: the payload is `{ sid, status, error_code }`, as the route keeps it.
const ready = databaseTestsReady && Boolean(migrationUrl);

describe('decideTwilioStatus', () => {
  const sid = `SM${'0'.repeat(31)}1`;
  test('delivered and read are delivered; undelivered and failed are failed', () => {
    expect(decideTwilioStatus('sms.status.delivered', { sid })).toEqual({
      kind: 'apply',
      outcome: 'delivered',
      sid,
    });
    expect(decideTwilioStatus('sms.status.read', { sid })).toMatchObject({ outcome: 'delivered' });
    expect(decideTwilioStatus('sms.status.undelivered', { sid })).toMatchObject({
      outcome: 'failed',
    });
    expect(decideTwilioStatus('sms.status.failed', { sid })).toMatchObject({ outcome: 'failed' });
  });

  test('another status or no readable message id is unreadable', () => {
    expect(decideTwilioStatus('sms.status.sent', { sid })).toEqual({ kind: 'unreadable' });
    for (const payload of [null, {}, { sid: 7 }, { sid: 'XX123' }]) {
      expect(decideTwilioStatus('sms.status.delivered', payload)).toEqual({ kind: 'unreadable' });
    }
  });
});

describe.skipIf(!ready)('twilio status events (app_worker)', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const run = crypto.randomUUID().replaceAll('-', '');
  const rows: string[] = [];
  const challenges: string[] = [];
  let n = 0;
  /** A message id unique to this run, in Twilio's shape. */
  const nextSid = () => `SM${run.slice(0, 24)}${String((n += 1)).padStart(8, '0')}`;

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 1 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    if (rows.length > 0) await owner`DELETE FROM webhook_events WHERE id IN ${owner(rows)}`;
    if (challenges.length > 0) {
      await owner`DELETE FROM otp_challenges WHERE id IN ${owner(challenges)}`;
    }
    await owner.end();
    await worker.close();
  });

  /** A phone code whose send Twilio accepted as `sid`. */
  const sentCode = async (sid: string) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO otp_challenges (purpose, channel, destination_hash, code_hash, expires_at,
                                  max_attempts, country)
      VALUES ('phone_verify', 'sms', sha256(convert_to(${crypto.randomUUID()}, 'UTF8')),
              'synthetic', now() + interval '5 minutes', 3, 'QY')
      RETURNING id::text AS id`;
    challenges.push(row!.id);
    await withWorkerTx(worker, (tx) =>
      recordOtpSend(tx, {
        challengeId: row!.id,
        provider: 'twilio',
        result: { providerMessageId: sid },
      }),
    );
    return row!.id;
  };
  const stored = async (sid: string, status: string) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('twilio', ${`${sid}:${status}`}, ${`sms.status.${status}`}, true,
              ${JSON.stringify({ sid, status, error_code: null })}::text::jsonb)
      RETURNING id::text AS id`;
    rows.push(row!.id);
    return row!.id;
  };
  const code = async (id: string) =>
    (
      await owner<{ delivered: boolean; failed: boolean }[]>`
        SELECT delivered_at IS NOT NULL AS delivered, delivery_failed_at IS NOT NULL AS failed
          FROM otp_challenges WHERE id = ${id}::uuid`
    )[0];
  const event = async (id: string) =>
    (
      await owner<{ status: string; error: string | null; attempts: number; outcome: unknown }[]>`
        SELECT status, last_error AS error, attempts, attempt_log -> -1 -> 'outcome' AS outcome
          FROM webhook_events WHERE id = ${id}::uuid`
    )[0];
  const apply = (only: string[]) =>
    processTwilioStatusEvents(
      (fn) => withWorkerTx(worker, fn),
      () => false,
      only,
    );

  test('a delivered, read or failed receipt reaches its code; a receipt for no code is ignored', async () => {
    const [a, b, c] = [nextSid(), nextSid(), nextSid()];
    const delivered = await sentCode(a);
    const read = await sentCode(b);
    const failed = await sentCode(c);
    const events = {
      delivered: await stored(a, 'delivered'),
      read: await stored(b, 'read'),
      failed: await stored(c, 'undelivered'),
      stranger: await stored(nextSid(), 'delivered'),
    };
    expect(await apply(Object.values(events))).toEqual({ delivered: 2, failed: 1, no_match: 1 });
    expect(await code(delivered)).toEqual({ delivered: true, failed: false });
    expect(await code(read)).toEqual({ delivered: true, failed: false });
    expect(await code(failed)).toEqual({ delivered: false, failed: true });
    expect(await event(events.delivered)).toMatchObject({
      status: 'processed',
      attempts: 1,
      outcome: 'delivered',
    });
    expect(await event(events.stranger)).toMatchObject({ status: 'ignored', outcome: 'no_match' });
    // A processed event is never claimed again.
    expect(await apply(Object.values(events))).toEqual({});
  });

  test('an unreadable stored event is marked failed and the ones behind it still run', async () => {
    const sid = nextSid();
    const id = await sentCode(sid);
    const [bad] = await owner<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('twilio', ${`${run}:bad`}, 'sms.status.delivered', true, '{}'::jsonb)
      RETURNING id::text AS id`;
    rows.push(bad!.id);
    const good = await stored(sid, 'failed');
    expect(await takeTwilioStatusEvent((fn) => withWorkerTx(worker, fn), [bad!.id])).toBe(
      'unreadable',
    );
    expect(await event(bad!.id)).toMatchObject({ status: 'failed', error: 'unreadable' });
    expect(await apply([bad!.id, good])).toEqual({ failed: 1 });
    expect(await code(id)).toEqual({ delivered: false, failed: true });
  });

  test('a trusted-contact reply (`sms.inbound`) and an unsigned row are never taken', async () => {
    const [inbound] = await owner<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('twilio', ${nextSid()}, 'sms.inbound', true, '{"reply":"other"}'::jsonb)
      RETURNING id::text AS id`;
    const [unsigned] = await owner<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, status)
      VALUES ('twilio', ${`${nextSid()}:delivered`}, 'sms.status.delivered', false, '{}'::jsonb,
              'received')
      RETURNING id::text AS id`;
    rows.push(inbound!.id, unsigned!.id);
    expect(await apply([inbound!.id, unsigned!.id])).toEqual({});
    expect((await event(inbound!.id))!.status).toBe('received');
  });

  /** The whole `notifications.deliver` job, scoped to these status events and nothing else. */
  const job = (ids: string[], twilioStatusEvents?: () => Promise<never>) =>
    createNotificationsDeliver({
      only: {
        broadcastIds: [],
        resendEventIds: [],
        trustedMessageIds: [],
        twilioStatusEventIds: ids,
      },
      settings: () => ({
        onlyNotificationIds: [],
        sender: createRecordingSenders().email,
        smsSenders: {},
        smsVendor: () => Promise.resolve('console'),
        cipher: null,
        inbox: null,
        siteUrl: 'https://www.example.test',
        clock: () => new Date(),
      }),
      runMs: 50,
      pollMs: 1,
      ...(twilioStatusEvents ? { twilioStatusEvents } : {}),
    });

  test('the notifications.deliver job applies the status events at the start of its run', async () => {
    const sid = nextSid();
    const id = await sentCode(sid);
    const row = await stored(sid, 'delivered');
    const logger = recordingLogger();
    await job([row]).handle({}, { database: worker, logger });
    expect(await code(id)).toEqual({ delivered: true, failed: false });
    expect(logger.lines).toContainEqual({
      level: 'info',
      message: 'twilio status events applied',
      fields: { delivered: 1 },
    });
  });

  test('a failure in the status step is logged by kind and the run goes on', async () => {
    const logger = recordingLogger();
    await job([crypto.randomUUID()], () => Promise.reject(new TypeError('x'))).handle(
      {},
      { database: worker, logger },
    );
    expect(logger.lines).toContainEqual({
      level: 'warn',
      message: 'twilio status events not applied',
      fields: { error: 'TypeError' },
    });
  });
});
