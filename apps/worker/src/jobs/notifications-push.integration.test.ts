import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withWorkerTx, type Database } from '@1minitman/db';
import type { TestTemplateCode } from '@1minitman/db/test-support';
import {
  createRecordingSenders,
  SenderError,
  type PushMessage,
  type PushSender,
  type PushTicket,
} from '@1minitman/messaging';
import { createFieldCipher, localMasterKeySource } from '@1minitman/storage';
import postgres from 'postgres';
import {
  deliverNext,
  deliverOne,
  NO_PUSH_TOKEN,
  paramColumn,
  PUSH_LEASE_MS,
  SEND_OUTCOME_UNKNOWN,
  type DeliveryDeps,
  type PendingSms,
  type RunTx,
} from '../notifications/deliver';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';

// notifications.deliver, push (MOD-11-WRK-02a; TRX-191; MOD-11 rules 4, 5, 7, 9, 12) as
// app_worker. The suite makes its own templates (N85–N88) and copy, and dates its rows in 1999 so
// they are the oldest due rows whatever else the database holds. Tokens and addresses are
// synthetic; the vendor is a fake that records what it was given.
const ready = databaseTestsReady && Boolean(migrationUrl);

const CODES = ['N85', 'N86', 'N87', 'N88'] as const satisfies readonly TestTemplateCode[];
/** A country code tests may add (`TEST_COUNTRY_CODES`). */
const COUNTRY = 'QM';

type Vendor = PushSender & { calls: PushMessage[][] };
const vendor = (answer: (messages: readonly PushMessage[]) => PushTicket[]): Vendor => {
  const calls: PushMessage[][] = [];
  return {
    provider: 'expo',
    calls,
    send: (messages) => {
      calls.push([...messages]);
      return Promise.resolve(answer(messages));
    },
  };
};
const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(32).fill(9)));
const allOk = () => vendor((messages) => messages.map((_, i) => ({ status: 'ok', id: `tk_${i}` })));

describe.skipIf(!ready)('notifications.deliver: push', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const run = crypto.randomUUID().slice(0, 8);
  const made: string[] = [];
  const members: string[] = [];

  const clearTest = async () => {
    await owner`DELETE FROM inbox_items WHERE template_code IN ${owner(CODES)}`;
    await owner`DELETE FROM notifications WHERE template_code IN ${owner(CODES)}`;
    await owner`DELETE FROM notification_templates WHERE code IN ${owner(CODES)}`;
    await owner`DELETE FROM i18n_strings WHERE key LIKE 'test.wrk02a.%'`;
  };

  const template = (code: string, category: string, required: string[], bypass = false) => owner`
    INSERT INTO notification_templates
      (code, category_key, channels, required_channels, trigger_desc, title_key, body_key,
       deep_link, throttle_rule, bypass_quiet_hours)
    VALUES (${code}, ${category}, '{push,in_app}'::notif_channel_t[],
            ${owner.array(required)}::notif_channel_t[], 'synthetic test template',
            ${`test.wrk02a.${code}.title`}, ${`test.wrk02a.${code}.body`}, 'D5-Match', 'none',
            ${bypass})`;

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    await clearTest();
    await owner`DELETE FROM countries WHERE iso2 = ${COUNTRY}`;
    await owner`INSERT INTO countries (iso2, name_key, dial_code, timezone_default)
      VALUES (${COUNTRY}, 'test.country', '+999', 'UTC')`;
    await template('N85', 'likes', []); // switchable, push on by default
    await template('N86', 'security', ['push'], true); // required, bypasses quiet hours
    await template('N87', 'groups', []); // switchable, push off by default
    await owner`
      INSERT INTO i18n_strings (key, locale, value, is_icu, status)
      VALUES ('test.wrk02a.N85.title', 'en', 'New like', true, 'published'),
             ('test.wrk02a.N85.body', 'en', '{name} likes you', true, 'published'),
             ('test.wrk02a.N86.title', 'en', 'Security', false, 'published'),
             ('test.wrk02a.N86.body', 'en', 'Check your account', false, 'published'),
             ('test.wrk02a.N87.title', 'en', 'Groups', false, 'published'),
             ('test.wrk02a.N87.body', 'en', 'A group event', false, 'published')`;
  });

  afterEach(async () => {
    if (made.length > 0) await owner`DELETE FROM notifications WHERE id IN ${owner(made)}`;
    made.length = 0;
  });

  afterAll(async () => {
    await clearTest();
    if (members.length > 0) await owner`DELETE FROM users WHERE id IN ${owner(members)}`;
    await owner`DELETE FROM countries WHERE iso2 = ${COUNTRY}`;
    await Promise.all([owner.end(), worker.close()]);
  });

  /** A member with the given push tokens; settings and country only when given. */
  const member = async (
    options: {
      tokens?: { permission?: string; active?: boolean; platform?: 'ios' | 'android' }[];
      settings?: { discreet?: boolean; quiet?: boolean; start?: string; end?: string };
      country?: string;
    } = {},
  ) => {
    const [user] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`push.${run}.${members.length}@example.test`},
                                                 ${options.country ?? null})
      RETURNING id`;
    const id = user!.id;
    members.push(id);
    const tokens: string[] = [];
    for (const token of options.tokens ?? [{}]) {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO push_tokens (user_id, token, platform, os_permission, is_active)
        VALUES (${id}, ${`ExpoPushToken[w2a${crypto.randomUUID().replaceAll('-', '')}]`},
                ${token.platform ?? 'ios'}, ${token.permission ?? 'granted'}, ${token.active ?? true})
        RETURNING id`;
      tokens.push(row!.id);
    }
    if (options.settings) {
      const s = options.settings;
      await owner`
        INSERT INTO user_settings (user_id, discreet_mode, quiet_hours_enabled, quiet_hours_start,
                                   quiet_hours_end)
        VALUES (${id}, ${s.discreet ?? false}, ${s.quiet ?? true}, ${s.start ?? '23:00'},
                ${s.end ?? '07:00'})`;
    }
    return { id, tokens };
  };

  const pushRow = async (userId: string, code: string, params: Record<string, unknown> = {}) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO notifications (user_id, template_code, channel, locale, params, scheduled_for)
      VALUES (${userId}, ${code}, 'push', 'en', ${owner.json(params as never)},
              '1999-01-01T00:00:00Z') RETURNING id`;
    made.push(row!.id);
    return row!.id;
  };

  /** A push row with a sealed `code` param (GAP-MOD11-13), bound to its `recipient_ref_id`. */
  const sealedRow = async (userId: string) => {
    const refId = crypto.randomUUID();
    const sealed = Buffer.from(
      await cipher.encrypt(paramColumn('code_enc'), refId, new TextEncoder().encode('424242')),
    ).toString('base64');
    const params = { name: 'Ada', code_enc: sealed };
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO notifications (user_id, template_code, channel, locale, params, scheduled_for,
                                 recipient_ref_id)
      VALUES (${userId}, 'N85', 'push', 'en', ${owner.json(params as never)},
              '1999-01-01T00:00:00Z', ${refId}) RETURNING id`;
    made.push(row!.id);
    return row!.id;
  };
  const paramsOf = async (id: string) => {
    const [row] = await owner<{ params: Record<string, unknown> }[]>`
      SELECT params FROM notifications WHERE id = ${id}`;
    return row!.params;
  };

  const state = async (id: string) => {
    const [row] = await owner<
      {
        status: string;
        error: string | null;
        attempts: number;
        provider: string | null;
        provider_msg_id: string | null;
        silent: boolean;
      }[]
    >`SELECT status::text AS status, error, attempts, provider, provider_msg_id, silent
        FROM notifications WHERE id = ${id}`;
    return row!;
  };
  const tickets = (id: string) => owner<
    { push_token_id: string; ticket_id: string | null; ticket_status: string }[]
  >`SELECT push_token_id, ticket_id, ticket_status FROM notification_push_tickets
     WHERE notification_id = ${id} ORDER BY ticket_status, push_token_id`;
  const token = async (id: string) => {
    const [row] = await owner<{ is_active: boolean; invalidated: boolean; success: boolean }[]>`
      SELECT is_active, invalidated_at IS NOT NULL AS invalidated,
             last_success_at IS NOT NULL AS success
        FROM push_tokens WHERE id = ${id}`;
    return row!;
  };

  const deps = (push: PushSender | null): DeliveryDeps => {
    const recording = createRecordingSenders();
    return {
      sender: recording.email,
      smsSenders: {},
      smsVendor: () => Promise.resolve(null),
      cipher: null,
      push,
    };
  };
  const inTx: RunTx = (fn) => withWorkerTx(worker, fn);
  /**
   * Delivers this test's own rows only (`onlyNotificationIds`, P-0495): the claim otherwise takes
   * the oldest due row of the whole table, whatever other suites left queued.
   */
  const deliver = (d: DeliveryDeps) => deliverOne(inTx, { ...d, onlyNotificationIds: [...made] });

  /** "HH:MM" in UTC, `minutes` from now. */
  const utcPlus = (minutes: number) =>
    new Date(Date.now() + minutes * 60_000).toISOString().slice(11, 16);

  test('migration 0044: the tickets table and the discreet copy', async () => {
    const columns = await owner<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns
       WHERE table_name = 'notification_push_tickets' ORDER BY ordinal_position`;
    // No message content and no token value: the token is a reference only (TRX-191 (8)).
    expect(columns.map((c) => c.column_name)).toEqual([
      'id',
      'notification_id',
      'push_token_id',
      'ticket_id',
      'ticket_status',
      'receipt_status',
      'checked_at',
      'created_at',
    ]);
    const copy = await owner<{ key: string; value: string }[]>`
      SELECT key, value FROM i18n_strings
       WHERE key LIKE 'notif.discreet.%' AND locale = 'en' AND status = 'published' ORDER BY key`;
    expect([...copy]).toEqual([
      { key: 'notif.discreet.body', value: 'You have a new notification' },
      { key: 'notif.discreet.title', value: '1minitman' },
    ]);
  });

  test("goes to the member's sendable tokens with sound, and records a ticket per device", async () => {
    const m = await member({
      tokens: [
        { permission: 'granted' },
        { permission: 'provisional' },
        { permission: 'denied' },
        { permission: 'granted', active: false },
      ],
      settings: { quiet: false },
    });
    const id = await pushRow(m.id, 'N85', { name: 'Ada' });
    const expo = allOk();
    expect(await deliver(deps(expo))).toEqual({
      id,
      templateCode: 'N85',
      channel: 'push',
      outcome: { kind: 'sent' },
    });
    expect(expo.calls).toHaveLength(1);
    expect(expo.calls[0]).toHaveLength(2);
    expect(expo.calls[0]![0]).toEqual({
      to: expect.stringMatching(/^ExpoPushToken\[/),
      title: 'New like',
      body: 'Ada likes you',
      data: { deep_link: 'D5-Match', notification_id: id },
      priority: 'high',
      sound: 'default',
      // Nothing unread: the iOS badge is 0, sent so the icon clears (GAP-STD18-03).
      badge: 0,
    });
    expect(await state(id)).toEqual({
      status: 'sent',
      error: null,
      attempts: 1,
      provider: 'expo',
      provider_msg_id: 'tk_0',
      silent: false,
    });
    const recorded = await tickets(id);
    expect(recorded.map((t) => t.push_token_id).sort()).toEqual(m.tokens.slice(0, 2).sort());
    expect(recorded.every((t) => t.ticket_status === 'ok' && t.ticket_id !== null)).toBe(true);
    expect((await token(m.tokens[0]!)).success).toBe(true);
    expect((await token(m.tokens[2]!)).success).toBe(false);
  });

  test('an iOS push carries the badge: chats + activity, its own in-app row included; Android none (P-1385)', async () => {
    const m = await member({
      tokens: [{ platform: 'ios' }, { platform: 'android' }],
      settings: { quiet: false },
    });
    // Two unread inbox rows and one read; this push's own in-app row, due and not yet written.
    await owner`
      INSERT INTO inbox_items (user_id, template_code, deep_link, read_at)
      VALUES (${m.id}, 'N85', 'D5-Match', NULL), (${m.id}, 'N85', 'D5-Match', NULL),
             (${m.id}, 'N85', 'D5-Match', now())`;
    const id = await pushRow(m.id, 'N85', { name: 'Ada' });
    // Tracked in `made`: afterEach deletes it, so no later test's unfiltered claim can take it.
    const [inApp] = await owner<{ id: string }[]>`
      INSERT INTO notifications (user_id, template_code, channel, locale, params, scheduled_for)
      VALUES (${m.id}, 'N85', 'in_app', 'en', ${owner.json({ name: 'Ada' } as never)},
              '1999-01-01T00:00:00Z')
      RETURNING id`;
    made.push(inApp!.id);
    const expo = allOk();
    expect((await deliver(deps(expo)))?.outcome).toEqual({ kind: 'sent' });
    const sent = expo.calls[0]!;
    expect(sent).toHaveLength(2);
    const byToken = await owner<{ token: string; platform: string }[]>`
      SELECT token, platform::text AS platform FROM push_tokens WHERE user_id = ${m.id}`;
    const platformOf = (to: string) => byToken.find((t) => t.token === to)!.platform;
    const ios = sent.find((message) => platformOf(message.to) === 'ios')!;
    const android = sent.find((message) => platformOf(message.to) === 'android')!;
    expect(ios.badge).toBe(3);
    expect(android).not.toHaveProperty('badge');
    expect(await state(id)).toMatchObject({ status: 'sent' });
  });

  test('inside quiet hours in the market time zone the push is silent (rule 7)', async () => {
    const m = await member({
      country: COUNTRY,
      settings: { start: utcPlus(-60), end: utcPlus(60) },
    });
    const id = await pushRow(m.id, 'N85', { name: 'Ada' });
    const expo = allOk();
    expect((await deliver(deps(expo)))?.outcome).toEqual({ kind: 'sent' });
    expect(expo.calls[0]![0]).toMatchObject({ priority: 'normal' });
    expect(expo.calls[0]![0]).not.toHaveProperty('sound');
    expect((await state(id)).silent).toBe(true);
  });

  test('outside quiet hours in the market time zone the push has sound', async () => {
    const m = await member({
      country: COUNTRY,
      settings: { start: utcPlus(120), end: utcPlus(180) },
    });
    const id = await pushRow(m.id, 'N85', { name: 'Ada' });
    const expo = allOk();
    await deliver(deps(expo));
    expect(expo.calls[0]![0]).toMatchObject({ priority: 'high', sound: 'default' });
    expect((await state(id)).silent).toBe(false);
  });

  test('no known time zone: silent while quiet hours are on, unless the template bypasses them', async () => {
    const m = await member();
    const quiet = await pushRow(m.id, 'N85', { name: 'Ada' });
    const expo = allOk();
    await deliver(deps(expo));
    expect((await state(quiet)).silent).toBe(true);
    const loud = await pushRow(m.id, 'N86');
    await deliver(deps(expo));
    expect(expo.calls[1]![0]).toMatchObject({ priority: 'high', sound: 'default' });
    expect((await state(loud)).silent).toBe(false);
  });

  test('discreet mode replaces the title and body (rule 9)', async () => {
    const m = await member({ settings: { discreet: true, quiet: false } });
    await pushRow(m.id, 'N85', { name: 'Ada' });
    const expo = allOk();
    await deliver(deps(expo));
    expect(expo.calls[0]![0]).toMatchObject({
      title: '1minitman',
      body: 'You have a new notification',
    });
  });

  test("the member's switch and the default decide; a required channel is always sent (rules 4, 5)", async () => {
    const m = await member({ settings: { quiet: false } });
    await owner`INSERT INTO notification_preferences (user_id, category_key, channel, enabled)
      VALUES (${m.id}, 'likes', 'push', false), (${m.id}, 'security', 'push', false)`;
    const expo = allOk();
    const off = await pushRow(m.id, 'N85', { name: 'Ada' });
    expect((await deliver(deps(expo)))?.outcome).toEqual({
      kind: 'suppressed',
      reason: 'preference_off',
    });
    expect(await state(off)).toMatchObject({ status: 'suppressed', error: 'preference_off' });
    const byDefault = await pushRow(m.id, 'N87');
    expect((await deliver(deps(expo)))?.outcome).toMatchObject({ kind: 'suppressed' });
    expect((await state(byDefault)).status).toBe('suppressed');
    const required = await pushRow(m.id, 'N86');
    expect((await deliver(deps(expo)))?.outcome).toEqual({ kind: 'sent' });
    expect((await state(required)).status).toBe('sent');
    expect(expo.calls).toHaveLength(1);
  });

  test('no token the phone allows: suppressed, nothing sent', async () => {
    const m = await member({ tokens: [{ permission: 'denied' }] });
    const id = await pushRow(m.id, 'N85', { name: 'Ada' });
    const expo = allOk();
    expect((await deliver(deps(expo)))?.outcome).toEqual({
      kind: 'suppressed',
      reason: NO_PUSH_TOKEN,
    });
    expect((await state(id)).error).toBe(NO_PUSH_TOKEN);
    expect(expo.calls).toHaveLength(0);
  });

  test('a device the vendor says is gone is deactivated at once (rule 12)', async () => {
    const m = await member({ tokens: [{}, {}], settings: { quiet: false } });
    const id = await pushRow(m.id, 'N85', { name: 'Ada' });
    // Tokens go newest first, so the first ticket is the second token's.
    const expo = vendor(() => [
      { status: 'error', error: 'device_not_registered' },
      { status: 'ok', id: 'tk_live' },
    ]);
    expect((await deliver(deps(expo)))?.outcome).toEqual({ kind: 'sent' });
    expect((await state(id)).provider_msg_id).toBe('tk_live');
    expect(await token(m.tokens[1]!)).toEqual({
      is_active: false,
      invalidated: true,
      success: false,
    });
    expect(await token(m.tokens[0]!)).toEqual({
      is_active: true,
      invalidated: false,
      success: true,
    });
    const recorded = await tickets(id);
    expect(recorded.map((t) => [t.ticket_status, t.ticket_id])).toEqual([
      ['device_not_registered', null],
      ['ok', 'tk_live'],
    ]);
    // The deactivated token is not sent to again.
    const again = await pushRow(m.id, 'N85', { name: 'Ada' });
    const next = allOk();
    await deliver(deps(next));
    expect(next.calls[0]).toHaveLength(1);
    expect((await state(again)).status).toBe('sent');
  });

  test('every device refused: failed with the first refusal; a vendor failure: failed, no tickets', async () => {
    const m = await member({ settings: { quiet: false } });
    const refused = await pushRow(m.id, 'N85', { name: 'Ada' });
    await deliver(deps(vendor(() => [{ status: 'error', error: 'message_too_big' }])));
    expect(await state(refused)).toMatchObject({ status: 'failed', error: 'push_message_too_big' });
    const down = await pushRow(m.id, 'N85', { name: 'Ada' });
    const failing: PushSender = {
      provider: 'expo',
      send: () => Promise.reject(new SenderError('expo', 'unavailable', { status: 503 })),
    };
    expect((await deliver(deps(failing)))?.outcome).toMatchObject({ kind: 'failed' });
    expect((await state(down)).status).toBe('failed');
    expect([...(await tickets(down))]).toEqual([]);
  });

  test('a collapse key rides in the push data (TRX-192 (3))', async () => {
    const m = await member({ settings: { quiet: false } });
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO notifications (user_id, template_code, channel, locale, params, scheduled_for, collapse_key)
      VALUES (${m.id}, 'N85', 'push', 'en', ${owner.json({ name: 'Ada' } as never)},
              '1999-01-01T00:00:00Z', 'chat-7') RETURNING id`;
    made.push(row!.id);
    const expo = allOk();
    expect((await deliver(deps(expo)))?.outcome).toEqual({ kind: 'sent' });
    expect(expo.calls[0]![0]!.data).toEqual({
      deep_link: 'D5-Match',
      notification_id: row!.id,
      collapse_key: 'chat-7',
    });
  });

  test('a sealed param is cleared after a send and after a vendor failure', async () => {
    const m = await member({ settings: { quiet: false } });
    const sent = await sealedRow(m.id);
    expect((await deliver({ ...deps(allOk()), cipher }))?.outcome).toEqual({ kind: 'sent' });
    expect(await paramsOf(sent)).toEqual({ name: 'Ada' });
    const failed = await sealedRow(m.id);
    const failing: PushSender = {
      provider: 'expo',
      send: () => Promise.reject(new SenderError('expo', 'unavailable', { status: 503 })),
    };
    expect((await deliver({ ...deps(failing), cipher }))?.outcome).toMatchObject({
      kind: 'failed',
    });
    expect(await paramsOf(failed)).toEqual({ name: 'Ada' });
  });

  test('no push sender: the row waits, unmarked', async () => {
    const m = await member();
    const id = await pushRow(m.id, 'N85', { name: 'Ada' });
    expect((await deliver(deps(null)))?.outcome).toEqual({
      kind: 'waiting',
      reason: 'sender_not_configured',
    });
    expect(await state(id)).toMatchObject({ status: 'queued', provider: null, attempts: 0 });
  });

  test('a crash between the send and its write: the marked row is never sent again (TRX-191 (6))', async () => {
    const m = await member({ settings: { quiet: false } });
    const id = await pushRow(m.id, 'N85', { name: 'Ada' });
    const expo = allOk();
    const pending = (await inTx((tx) => deliverNext(tx, deps(expo)))) as PendingSms;
    expect(pending.id).toBe(id);
    // The marker committed: vendor, one attempt, a lease.
    expect(await state(id)).toMatchObject({ status: 'queued', provider: 'expo', attempts: 1 });
    // The vendor takes the push, then the process dies before the result is written.
    const crash: RunTx = () => Promise.reject(new Error('process died'));
    await expect(pending.send(crash)).rejects.toThrow('process died');
    expect(expo.calls).toHaveLength(1);
    expect(await state(id)).toMatchObject({ status: 'queued', provider_msg_id: null });
    // Within the lease no run takes it. This test is of the job's own claim, so it stays
    // unfiltered; its row is dated 1990, before anything another suite can leave (P-0495).
    expect((await deliverOne(inTx, deps(expo)))?.id).not.toBe(id);
    // Past the lease the next run ends it unknown, without a second send.
    await owner`UPDATE notifications SET scheduled_for = '1990-01-01T00:00:00Z' WHERE id = ${id}`;
    expect(PUSH_LEASE_MS).toBeGreaterThan(0);
    expect((await deliverOne(inTx, deps(expo)))?.outcome).toEqual({
      kind: 'failed',
      error: SEND_OUTCOME_UNKNOWN,
    });
    expect(expo.calls).toHaveLength(1);
    expect(await state(id)).toMatchObject({
      status: 'failed',
      error: SEND_OUTCOME_UNKNOWN,
      attempts: 1,
    });
  });
});
