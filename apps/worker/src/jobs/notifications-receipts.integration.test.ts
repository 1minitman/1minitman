import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withWorkerTx, type Database } from '@1minitman/db';
import type { TestTemplateCode } from '@1minitman/db/test-support';
import { createFieldCipher, localMasterKeySource } from '@1minitman/storage';
import {
  createRecordingSenders,
  EXPO_RECEIPTS_MAX,
  SenderError,
  type PushReceipt,
  type PushSender,
} from '@1minitman/messaging';
import postgres from 'postgres';
import type { RunTx } from '../notifications/deliver';
import { checkReceipts } from '../notifications/receipts';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { createNotificationsDeliver } from './notifications-deliver';

// Push receipts (MOD-11-WRK-02c; TRX-193; MOD-11 rule 12) as app_worker. The suite makes its own
// template (N84) and dates its tickets against the database's clock: `ready` is past Expo's wait,
// `young` is not, `stale` is past the time Expo keeps receipts. Tokens are synthetic; the vendor
// is a fake that answers the receipts it is given and records what it was asked.
const ready = databaseTestsReady && Boolean(migrationUrl);

const CODE: TestTemplateCode = 'N84';
const AGE = { ready: '20 minutes', young: '5 minutes', stale: '25 hours' } as const;

type Vendor = PushSender & { asked: string[][] };
const vendor = (answers: Record<string, PushReceipt>, fail = false): Vendor => {
  const asked: string[][] = [];
  return {
    provider: 'expo',
    asked,
    send: () => Promise.reject(new Error('no sends in this suite')),
    receipts: (ids) => {
      asked.push([...ids]);
      if (fail) return Promise.reject(new SenderError('expo', 'unavailable', { status: 503 }));
      return Promise.resolve(
        new Map(ids.flatMap((id) => (answers[id] ? [[id, answers[id]] as const] : []))),
      );
    },
  };
};

describe.skipIf(!ready)('notifications.deliver: push receipts', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const run = crypto.randomUUID().slice(0, 8);
  const members: string[] = [];
  const made: string[] = [];
  const runTx: RunTx = (fn) => withWorkerTx(worker, fn);

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 2, onnotice: () => {} });
    await owner`DELETE FROM notifications WHERE template_code = ${CODE}`;
    await owner`DELETE FROM notification_templates WHERE code = ${CODE}`;
    await owner`
      INSERT INTO notification_templates
        (code, category_key, channels, required_channels, trigger_desc, title_key, body_key,
         deep_link, throttle_rule)
      VALUES (${CODE}, 'likes', '{push}'::notif_channel_t[], '{}'::notif_channel_t[],
              'synthetic test template', 'test.wrk02c.title', 'test.wrk02c.body', 'D5-Match',
              'none')`;
  });

  afterEach(async () => {
    if (made.length > 0) await owner`DELETE FROM notifications WHERE id IN ${owner(made)}`;
    made.length = 0;
  });

  afterAll(async () => {
    await owner`DELETE FROM notifications WHERE template_code = ${CODE}`;
    await owner`DELETE FROM notification_templates WHERE code = ${CODE}`;
    if (members.length > 0) await owner`DELETE FROM users WHERE id IN ${owner(members)}`;
    await Promise.all([owner.end(), worker.close()]);
  });

  /** A member with `count` active push tokens. */
  const member = async (count = 1) => {
    const [user] = await owner<{ id: string }[]>`
      INSERT INTO users (email) VALUES (${`receipts.${run}.${members.length}@example.test`})
      RETURNING id`;
    members.push(user!.id);
    const tokens: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const [token] = await owner<{ id: string }[]>`
        INSERT INTO push_tokens (user_id, token, platform)
        VALUES (${user!.id}, ${`ExpoPushToken[w2c${crypto.randomUUID().replaceAll('-', '')}]`},
                'ios')
        RETURNING id`;
      tokens.push(token!.id);
    }
    return { id: user!.id, tokens };
  };

  /** A sent push row with one `ok` ticket per token, all sent `age` ago. Ticket ids by token. */
  const sentPush = async (
    m: { id: string; tokens: string[] },
    age: string,
    status: 'sent' | 'opened' = 'sent',
  ) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO notifications (user_id, template_code, channel, locale, scheduled_for, status,
                                 provider, sent_at, attempts)
      VALUES (${m.id}, ${CODE}, 'push', 'en', now() - ${age}::interval, ${status}, 'expo',
              now() - ${age}::interval, 1)
      RETURNING id`;
    made.push(row!.id);
    const tickets: string[] = [];
    for (const token of m.tokens) {
      const ticket = `rc_${crypto.randomUUID()}`;
      await owner`
        INSERT INTO notification_push_tickets (notification_id, push_token_id, ticket_id,
                                               ticket_status, created_at)
        VALUES (${row!.id}, ${token}, ${ticket}, 'ok', now() - ${age}::interval)`;
      tickets.push(ticket);
    }
    return { id: row!.id, tickets };
  };

  const ticketsOf = async (notificationId: string) => [
    ...(await owner<{ ticket_id: string; receipt_status: string | null; checked: boolean }[]>`
      SELECT ticket_id, receipt_status, checked_at IS NOT NULL AS checked
        FROM notification_push_tickets WHERE notification_id = ${notificationId}
       ORDER BY ticket_id`),
  ];
  const statusOf = async (notificationId: string) =>
    (
      await owner<
        { status: string }[]
      >`SELECT status FROM notifications WHERE id = ${notificationId}`
    )[0]!.status;
  const tokenOf = async (tokenId: string) =>
    (
      await owner<{ is_active: boolean; invalidated: boolean; succeeded: boolean }[]>`
        SELECT is_active, invalidated_at IS NOT NULL AS invalidated,
               last_success_at IS NOT NULL AS succeeded
          FROM push_tokens WHERE id = ${tokenId}`
    )[0]!;
  const receiptOf = async (notificationId: string, ticket: string) =>
    (await ticketsOf(notificationId)).find((t) => t.ticket_id === ticket)?.receipt_status;

  test('an ok receipt delivers the row; a gone device deactivates its token (rule 12)', async () => {
    const m = await member(2);
    const push = await sentPush(m, AGE.ready);
    const [okTicket, goneTicket] = push.tickets as [string, string];
    const expo = vendor({
      [okTicket]: { status: 'ok' },
      [goneTicket]: { status: 'error', error: 'device_not_registered' },
    });
    const counts = await checkReceipts(runTx, expo);
    expect(expo.asked.flat()).toEqual(expect.arrayContaining([okTicket, goneTicket]));
    expect(await receiptOf(push.id, okTicket)).toBe('ok');
    expect(await receiptOf(push.id, goneTicket)).toBe('device_not_registered');
    expect(await statusOf(push.id)).toBe('delivered');
    expect(await tokenOf(m.tokens[0]!)).toEqual({
      is_active: true,
      invalidated: false,
      succeeded: true,
    });
    expect(await tokenOf(m.tokens[1]!)).toMatchObject({ is_active: false, invalidated: true });
    expect(counts?.skipped).toBeUndefined();
    expect(counts!.checked).toBeGreaterThanOrEqual(2);
    expect(counts!.delivered).toBeGreaterThanOrEqual(1);
    expect(counts!.invalidated).toBeGreaterThanOrEqual(1);
    expect(counts!.errors.device_not_registered).toBeGreaterThanOrEqual(1);

    // A second pass finds nothing left to ask about these tickets.
    const again = vendor({});
    await checkReceipts(runTx, again);
    expect(again.asked.flat()).not.toContain(okTicket);
  });

  test('other errors are kept and the row stays sent; the token stays active', async () => {
    const m = await member();
    const push = await sentPush(m, AGE.ready);
    await checkReceipts(
      runTx,
      vendor({ [push.tickets[0]!]: { status: 'error', error: 'message_too_big' } }),
    );
    expect(await receiptOf(push.id, push.tickets[0]!)).toBe('message_too_big');
    expect(await statusOf(push.id)).toBe('sent');
    expect(await tokenOf(m.tokens[0]!)).toEqual({
      is_active: true,
      invalidated: false,
      succeeded: false,
    });
  });

  test('delivered only from sent: an opened row stays opened', async () => {
    const m = await member();
    const push = await sentPush(m, AGE.ready, 'opened');
    await checkReceipts(runTx, vendor({ [push.tickets[0]!]: { status: 'ok' } }));
    expect(await receiptOf(push.id, push.tickets[0]!)).toBe('ok');
    expect(await statusOf(push.id)).toBe('opened');
  });

  test('too young: not asked; no receipt yet: untouched; past keeping: expired', async () => {
    const m = await member();
    const young = await sentPush(m, AGE.young);
    const waiting = await sentPush(m, AGE.ready);
    const stale = await sentPush(m, AGE.stale);
    const expo = vendor({ [stale.tickets[0]!]: { status: 'ok' } });
    const counts = await checkReceipts(runTx, expo);
    const asked = expo.asked.flat();
    expect(asked).toContain(waiting.tickets[0]!);
    expect(asked).not.toContain(young.tickets[0]);
    expect(asked).not.toContain(stale.tickets[0]);
    expect(await ticketsOf(young.id)).toEqual([
      { ticket_id: young.tickets[0]!, receipt_status: null, checked: false },
    ]);
    expect(await ticketsOf(waiting.id)).toEqual([
      { ticket_id: waiting.tickets[0]!, receipt_status: null, checked: false },
    ]);
    expect(await ticketsOf(stale.id)).toEqual([
      { ticket_id: stale.tickets[0]!, receipt_status: 'expired', checked: true },
    ]);
    expect(await statusOf(stale.id)).toBe('sent');
    expect(counts!.expired).toBeGreaterThanOrEqual(1);
  });

  test('one vendor call of at most the batch, oldest first', async () => {
    const m = await member();
    const push = await sentPush(m, AGE.ready);
    const expo = vendor({});
    await checkReceipts(runTx, expo);
    expect(expo.asked).toHaveLength(1);
    expect(expo.asked[0]!.length).toBeLessThanOrEqual(EXPO_RECEIPTS_MAX);
    expect(expo.asked[0]).toContain(push.tickets[0]);
  });

  test('a failed vendor call writes nothing but the expiries', async () => {
    const m = await member();
    const push = await sentPush(m, AGE.ready);
    const stale = await sentPush(m, AGE.stale);
    const counts = await checkReceipts(runTx, vendor({}, true));
    expect(counts?.skipped).toBe('vendor_failed');
    expect(await receiptOf(push.id, push.tickets[0]!)).toBeNull();
    expect(await receiptOf(stale.id, stale.tickets[0]!)).toBe('expired');
  });

  test('no sender with receipts: no pass', async () => {
    expect(await checkReceipts(runTx, null)).toBeNull();
    const { receipts: _receipts, ...sendOnly } = vendor({});
    expect(await checkReceipts(runTx, sendOnly)).toBeNull();
  });

  test('another pass writing: this one writes nothing', async () => {
    const m = await member();
    const push = await sentPush(m, AGE.ready);
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = owner.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('ntr:receipts'))`;
      locked();
      await released;
    });
    await isLocked;
    const counts = await checkReceipts(runTx, vendor({ [push.tickets[0]!]: { status: 'ok' } }));
    release();
    await holder;
    expect(counts?.skipped).toBe('busy');
    expect(await receiptOf(push.id, push.tickets[0]!)).toBeNull();
    expect(await statusOf(push.id)).toBe('sent');
  });

  test('a token a deliver run holds is not waited on: its ticket is left for the next pass', async () => {
    const m = await member(2);
    const push = await sentPush(m, AGE.ready);
    const [busyTicket, freeTicket] = push.tickets as [string, string];
    const answers = {
      [busyTicket]: { status: 'error', error: 'device_not_registered' },
      [freeTicket]: { status: 'ok' },
    } as const satisfies Record<string, PushReceipt>;
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    // As a deliver run's result transaction would hold it.
    const holder = owner.begin(async (tx) => {
      await tx`SELECT 1 FROM push_tokens WHERE id = ${m.tokens[0]!} FOR UPDATE`;
      locked();
      await released;
    });
    await isLocked;
    const started = Date.now();
    await checkReceipts(runTx, vendor(answers));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await receiptOf(push.id, busyTicket)).toBeNull();
    expect(await receiptOf(push.id, freeTicket)).toBe('ok');
    expect(await statusOf(push.id)).toBe('delivered');
    release();
    await holder;
    await checkReceipts(runTx, vendor(answers));
    expect(await receiptOf(push.id, busyTicket)).toBe('device_not_registered');
    expect(await tokenOf(m.tokens[0]!)).toMatchObject({ is_active: false, invalidated: true });
  });

  describe('in the job', () => {
    const job = (push: PushSender, receiptsBudgetMs: number) => {
      let clock = 0;
      return createNotificationsDeliver({
        // No notification, broadcast, Resend event or trusted message of another suite's: the
        // queue is empty at once, so the receipts are read (P-1461).
        only: {
          broadcastIds: [],
          resendEventIds: [],
          trustedMessageIds: [],
          twilioStatusEventIds: [],
        },
        settings: () => {
          const recording = createRecordingSenders();
          return {
            onlyNotificationIds: [],
            push,
            sender: recording.email,
            smsSenders: { termii: recording.sms },
            cipher: createFieldCipher(localMasterKeySource(new Uint8Array(32).fill(3))),
          };
        },
        runMs: 2_000,
        pollMs: 1,
        now: () => (clock += 10),
        receiptsBudgetMs,
      });
    };

    test('read once per run, when the queue is empty, and summarised by counts', async () => {
      const m = await member();
      const push = await sentPush(m, AGE.ready);
      const expo = vendor({ [push.tickets[0]!]: { status: 'ok' } });
      const logger = recordingLogger();
      await job(expo, 100).handle({}, { database: worker, logger });
      expect(expo.asked).toHaveLength(1);
      expect(await statusOf(push.id)).toBe('delivered');
      const text = JSON.stringify(logger.lines);
      expect(text).toContain('push receipts read');
      expect(text).not.toContain(push.tickets[0]);
      expect(text).not.toContain('ExpoPushToken');
    });

    test('not read when less of the run is left than its budget', async () => {
      const m = await member();
      const push = await sentPush(m, AGE.ready);
      const expo = vendor({ [push.tickets[0]!]: { status: 'ok' } });
      await job(expo, 60_000).handle({}, { database: worker, logger: recordingLogger() });
      expect(expo.asked).toHaveLength(0);
      expect(await statusOf(push.id)).toBe('sent');
    });

    test('a failed vendor call is logged by reason only', async () => {
      const m = await member();
      await sentPush(m, AGE.ready);
      const logger = recordingLogger();
      await job(vendor({}, true), 100).handle({}, { database: worker, logger });
      const text = JSON.stringify(logger.lines);
      expect(text).toContain('push receipts not read');
      expect(text).toContain('vendor_failed');
    });
  });
});
