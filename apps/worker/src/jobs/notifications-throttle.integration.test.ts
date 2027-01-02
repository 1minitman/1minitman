import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withWorkerTx, type Database } from '@1minitman/db';
import type { TestTemplateCode } from '@1minitman/db/test-support';
import { createHash } from 'node:crypto';
import {
  createRecordingSenders,
  type EmailSender,
  type PushMessage,
  type PushSender,
} from '@1minitman/messaging';
import { createFieldCipher, localMasterKeySource } from '@1minitman/storage';
import postgres from 'postgres';
import {
  deliverOne,
  RECIPIENT_COLUMN,
  SEND_OUTCOME_UNKNOWN,
  type DeliveryDeps,
  type RunTx,
} from '../notifications/deliver';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';

// notifications.deliver, throttles (MOD-11 rule 10; MOD-11-WRK-02b, TRX-192) as app_worker, with
// a moved clock (`deps.clock`). One template (N80) takes each throttle in turn; N90 checks the
// inbox grouping. Rows are dated 1998 or set at the moved time, members are synthetic, and the
// e-mail sender records what it was given.
const ready = databaseTestsReady && Boolean(migrationUrl);

const CODES = ['N80', 'N90'] as const satisfies readonly TestTemplateCode[];
/** Test countries (`TEST_COUNTRY_CODES`): Lagos keeps one offset; London moves on 28 March 2027. */
const LAGOS = 'QN';
const LONDON = 'QO';
const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(32).fill(7)));

describe.skipIf(!ready)('notifications.deliver: throttles (rule 10)', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const run = crypto.randomUUID().slice(0, 8);
  const made: string[] = [];
  const members: string[] = [];

  const clearTest = async () => {
    await owner`DELETE FROM inbox_items WHERE template_code IN ${owner(CODES)}`;
    await owner`DELETE FROM notifications WHERE template_code IN ${owner(CODES)}`;
    await owner`DELETE FROM notification_templates WHERE code IN ${owner(CODES)}`;
    await owner`DELETE FROM i18n_strings WHERE key LIKE 'test.wrk02b.%'`;
    await owner`DELETE FROM countries WHERE iso2 IN (${LAGOS}, ${LONDON})`;
  };

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 3 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    await clearTest();
    await owner`INSERT INTO countries (iso2, name_key, dial_code, timezone_default)
      VALUES (${LAGOS}, 'test.country', '+999', 'Africa/Lagos'),
             (${LONDON}, 'test.country', '+999', 'Europe/London')`;
    for (const code of CODES) {
      await owner`
        INSERT INTO notification_templates
          (code, category_key, channels, required_channels, trigger_desc, title_key, body_key,
           deep_link, throttle_rule)
        VALUES (${code}, 'account', '{email,in_app}'::notif_channel_t[], '{email}'::notif_channel_t[],
                'synthetic test template', ${`test.wrk02b.${code}.title`},
                ${`test.wrk02b.${code}.body`}, 'D16-Activity', 'test')`;
      await owner`
        INSERT INTO i18n_strings (key, locale, value, is_icu, status)
        VALUES (${`test.wrk02b.${code}.title`}, 'en', 'Throttle test', false, 'published'),
               (${`test.wrk02b.${code}.body`}, 'en', 'A synthetic message', false, 'published')`;
    }
  });

  afterEach(async () => {
    if (made.length > 0) await owner`DELETE FROM notifications WHERE id IN ${owner(made)}`;
    await owner`DELETE FROM inbox_items WHERE template_code IN ${owner(CODES)}`;
    made.length = 0;
  });

  afterAll(async () => {
    await clearTest();
    if (members.length > 0) await owner`DELETE FROM users WHERE id IN ${owner(members)}`;
    await Promise.all([owner.end(), worker.close()]);
  });

  const throttle = (code: string, value: Record<string, unknown>) =>
    owner`UPDATE notification_templates SET throttle = ${owner.json(value as never)} WHERE code = ${code}`;

  const member = async (country: string | null = null) => {
    const [user] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country)
      VALUES (${`throttle.${run}.${members.length}@example.test`}, ${country}) RETURNING id`;
    members.push(user!.id);
    return user!.id;
  };

  /** A queued row made, and due, at `created`; optionally already sent at `sent`. */
  const row = async (
    userId: string,
    created: string,
    options: {
      channel?: string;
      code?: string;
      sent?: string;
      collapse?: string;
      dedupe?: string;
    } = {},
  ) => {
    const [made_] = await owner<{ id: string }[]>`
      INSERT INTO notifications (user_id, template_code, channel, locale, scheduled_for, created_at,
                                 status, sent_at, collapse_key, dedupe_key)
      VALUES (${userId}, ${options.code ?? 'N80'}, ${options.channel ?? 'email'}, 'en',
              ${created}, ${created},
              ${options.sent ? 'sent' : 'queued'}, ${options.sent ?? null},
              ${options.collapse ?? null}, ${options.dedupe ?? null})
      RETURNING id`;
    made.push(made_!.id);
    return made_!.id;
  };

  const state = async (id: string) => {
    const [found] = await owner<{ status: string; error: string | null; until: string }[]>`
      SELECT status::text AS status, error,
             to_char(scheduled_for AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS until
        FROM notifications WHERE id = ${id}`;
    return found!;
  };
  /** `finish` stamps the database's now(); a moved-clock test puts the send at its own time. */
  const sentAt = (id: string, at: string) =>
    owner`UPDATE notifications SET sent_at = ${at} WHERE id = ${id} AND status = 'sent'`;

  const inTx: RunTx = (fn) => withWorkerTx(worker, fn);
  const at = (iso: string, sender?: EmailSender) => {
    const recording = createRecordingSenders();
    const deps: DeliveryDeps = {
      sender: sender ?? recording.email,
      smsSenders: {},
      smsVendor: () => Promise.resolve(null),
      cipher: null,
      clock: () => new Date(iso),
    };
    return { deps, emails: recording.emails };
  };
  /**
   * Delivers `id` if it is due; its outcome, else null. Only that row is claimed (`onlyNotificationIds`,
   * P-0495): delivery otherwise takes the oldest due row of the whole table, and rows other suites
   * left queued came first (this file's are dated 2027).
   */
  const deliverRow = async (deps: DeliveryDeps, id: string) => {
    const delivered = await deliverOne(inTx, { ...deps, onlyNotificationIds: [id] });
    return delivered?.id === id ? delivered.outcome : null;
  };

  test('onlyNotificationIds claims only those rows; without it the oldest due row goes', async () => {
    const a = await member();
    const b = await member();
    const older = await row(a, '1990-01-01T00:00:00Z');
    const newer = await row(b, '1990-01-02T00:00:00Z');
    const { deps } = at('1990-01-03T00:00:00Z');
    expect((await deliverOne(inTx, { ...deps, onlyNotificationIds: [newer] }))?.id).toBe(newer);
    // The default is the job's: the oldest due row of the whole table. a's row is due from
    // -infinity, before any row another suite can leave (P-1459).
    await owner`UPDATE notifications SET scheduled_for = '-infinity' WHERE id = ${older}`;
    expect((await deliverOne(inTx, deps))?.id).toBe(older);
  });

  describe('batch (N01, N02: at most one an hour)', () => {
    test('rule 10: the older like folds in at once; the newest is held to the end of the window across the hour', async () => {
      await throttle('N80', { kind: 'batch', window_seconds: 3600 });
      const m = await member();
      await row(m, '2027-01-10T10:50:00Z', { sent: '2027-01-10T10:50:00Z' });
      const first = await row(m, '2027-01-10T11:00:00Z');
      const second = await row(m, '2027-01-10T11:05:00Z');
      const now = at('2027-01-10T11:06:00Z');
      expect(await deliverRow(now.deps, first)).toEqual({ kind: 'suppressed', reason: 'batched' });
      expect(await deliverRow(now.deps, second)).toEqual({
        kind: 'held',
        status: 'batched',
        until: expect.stringMatching(/^2027-01-10 11:50:00/),
      });
      expect(await state(second)).toMatchObject({
        status: 'batched',
        until: '2027-01-10T11:50:00Z',
      });
      expect(now.emails).toHaveLength(0);
      // Before the window ends it is not taken; after, it goes, queued again first.
      expect(await deliverRow(at('2027-01-10T11:49:59Z').deps, second)).toBeNull();
      const end = at('2027-01-10T11:50:01Z');
      expect(await deliverRow(end.deps, second)).toEqual({ kind: 'sent' });
      expect(end.emails).toHaveLength(1);
      expect(await state(second)).toMatchObject({ status: 'sent', error: null });
      await sentAt(second, '2027-01-10T11:50:01Z');
      // A like after the window is held to the next window's end; one past it goes at once.
      const soon = await row(m, '2027-01-10T12:10:00Z');
      await deliverRow(at('2027-01-10T12:10:01Z').deps, soon);
      expect(await state(soon)).toMatchObject({ status: 'batched', until: '2027-01-10T12:50:01Z' });
      await owner`DELETE FROM notifications WHERE id = ${soon}`;
      const later = await row(m, '2027-01-10T12:55:00Z');
      expect(await deliverRow(at('2027-01-10T12:55:02Z').deps, later)).toEqual({ kind: 'sent' });
    });

    test('in-app is never held: the inbox row carries the window as its group', async () => {
      await throttle('N90', { kind: 'batch', window_seconds: 3600 });
      const m = await member();
      await row(m, '2027-01-10T10:50:00Z', {
        code: 'N90',
        channel: 'in_app',
        sent: '2027-01-10T10:50:00Z',
      });
      const id = await row(m, '2027-01-10T11:20:00Z', { code: 'N90', channel: 'in_app' });
      expect(await deliverRow(at('2027-01-10T11:21:00Z').deps, id)).toEqual({ kind: 'sent' });
      const [inbox] = await owner<{ group_key: string }[]>`
        SELECT group_key FROM inbox_items WHERE user_id = ${m}`;
      expect(inbox!.group_key).toBe('N90:2027-01-10T11:00:00.000Z');
    });
  });

  describe('collapse (N06 per chat, N30 per ticket)', () => {
    test('the newest waiting row of a key goes; older ones end collapsed; other keys are apart', async () => {
      await throttle('N80', { kind: 'collapse', by: 'chat' });
      const m = await member();
      const older = await row(m, '2027-01-10T11:00:00Z', { collapse: 'chat-1' });
      const newer = await row(m, '2027-01-10T11:00:05Z', { collapse: 'chat-1' });
      const other = await row(m, '2027-01-10T11:00:06Z', { collapse: 'chat-2' });
      const none = await row(m, '2027-01-10T11:00:07Z');
      const now = at('2027-01-10T11:00:10Z');
      expect(await deliverRow(now.deps, older)).toEqual({
        kind: 'suppressed',
        reason: 'collapsed',
      });
      expect(await deliverRow(now.deps, newer)).toEqual({ kind: 'sent' });
      expect(await deliverRow(now.deps, other)).toEqual({ kind: 'sent' });
      expect(await deliverRow(now.deps, none)).toEqual({ kind: 'sent' });
    });
  });

  describe('daily (N10 at 18:00 local, N34 first of the day)', () => {
    test('N10 in Lagos: held to 18:00, sent then; after 18:00 it waits for tomorrow; one a day', async () => {
      await throttle('N80', { kind: 'daily', local_time: '18:00' });
      const m = await member(LAGOS);
      const morning = await row(m, '2027-01-10T10:00:00Z'); // 11:00 in Lagos
      expect(await deliverRow(at('2027-01-10T10:05:00Z').deps, morning)).toMatchObject({
        kind: 'held',
        status: 'throttled',
      });
      expect(await state(morning)).toMatchObject({
        status: 'throttled',
        until: '2027-01-10T17:00:00Z',
      });
      expect(await deliverRow(at('2027-01-10T17:00:30Z').deps, morning)).toEqual({ kind: 'sent' });
      await sentAt(morning, '2027-01-10T17:00:30Z');
      // Made at 18:30 local with none waiting: tomorrow's 18:00, not now.
      const evening = await row(m, '2027-01-10T17:30:00Z');
      await deliverRow(at('2027-01-10T17:31:00Z').deps, evening);
      expect(await state(evening)).toMatchObject({
        status: 'throttled',
        until: '2027-01-11T17:00:00Z',
      });
      expect(await deliverRow(at('2027-01-11T17:00:10Z').deps, evening)).toEqual({ kind: 'sent' });
      await sentAt(evening, '2027-01-11T17:00:10Z');
      // A second one for the same local day ends at its slot.
      const again = await row(m, '2027-01-11T09:00:00Z');
      expect(await deliverRow(at('2027-01-11T17:01:00Z').deps, again)).toEqual({
        kind: 'suppressed',
        reason: 'daily_limit',
      });
    });

    test('N10 in London across the clock change: 18:00 GMT, then 18:00 BST', async () => {
      await throttle('N80', { kind: 'daily', local_time: '18:00' });
      const m = await member(LONDON);
      const saturday = await row(m, '2027-03-27T10:00:00Z');
      await deliverRow(at('2027-03-27T10:01:00Z').deps, saturday);
      expect((await state(saturday)).until).toBe('2027-03-27T18:00:00Z');
      const late = await row(m, '2027-03-27T19:00:00Z');
      await deliverRow(at('2027-03-27T19:01:00Z').deps, late);
      expect((await state(late)).until).toBe('2027-03-28T17:00:00Z');
    });

    test('N34 without a time: first of the local day goes, not UTC midnight', async () => {
      await throttle('N80', { kind: 'daily' });
      const m = await member(LAGOS);
      await row(m, '2027-01-10T22:30:00Z', { sent: '2027-01-10T22:30:00Z' }); // 23:30 in Lagos
      const sameDay = await row(m, '2027-01-10T22:40:00Z');
      expect(await deliverRow(at('2027-01-10T22:45:00Z').deps, sameDay)).toEqual({
        kind: 'suppressed',
        reason: 'daily_limit',
      });
      // 00:10 on the 11th in Lagos, still the 10th in UTC.
      const nextDay = await row(m, '2027-01-10T23:10:00Z');
      expect(await deliverRow(at('2027-01-10T23:10:30Z').deps, nextDay)).toEqual({ kind: 'sent' });
    });

    test('no known zone: UTC (GAP-MOD11-74)', async () => {
      await throttle('N80', { kind: 'daily', local_time: '18:00' });
      const m = await member();
      const id = await row(m, '2027-01-10T10:00:00Z');
      await deliverRow(at('2027-01-10T10:01:00Z').deps, id);
      expect((await state(id)).until).toBe('2027-01-10T18:00:00Z');
    });
  });

  describe('once', () => {
    test('within its window an earlier send stops it; past the window it goes', async () => {
      await throttle('N80', { kind: 'once', window_seconds: 86400 });
      const m = await member();
      await row(m, '2027-01-09T12:00:00Z', { sent: '2027-01-09T12:00:00Z' });
      const inside = await row(m, '2027-01-10T11:00:00Z');
      expect(await deliverRow(at('2027-01-10T11:00:01Z').deps, inside)).toEqual({
        kind: 'suppressed',
        reason: 'once',
      });
      const outside = await row(m, '2027-01-10T12:30:00Z');
      expect(await deliverRow(at('2027-01-10T12:30:01Z').deps, outside)).toEqual({ kind: 'sent' });
    });

    test('a sibling marked and in flight counts as sent (its send runs after the marker commits)', async () => {
      await throttle('N80', { kind: 'once' });
      const m = await member();
      const [flying] = await owner<{ id: string }[]>`
        INSERT INTO notifications (user_id, template_code, channel, locale, scheduled_for, status, provider, attempts)
        VALUES (${m}, 'N80', 'email', 'en', '2099-01-01T00:00:00Z', 'queued', 'recording', 1) RETURNING id`;
      made.push(flying!.id);
      const id = await row(m, '2027-01-10T11:00:00Z');
      expect(await deliverRow(at('2027-01-10T11:00:01Z').deps, id)).toEqual({
        kind: 'suppressed',
        reason: 'once',
      });
    });

    test('with `by`, once per key; without a window, once ever', async () => {
      await throttle('N80', { kind: 'once', by: 'event' });
      const m = await member();
      await row(m, '2026-01-01T00:00:00Z', { sent: '2026-01-01T00:00:00Z', dedupe: 'event-1' });
      const other = await row(m, '2027-01-10T11:00:00Z', { dedupe: 'event-2' });
      expect(await deliverRow(at('2027-01-10T11:00:01Z').deps, other)).toEqual({ kind: 'sent' });
      await throttle('N80', { kind: 'once' });
      const ever = await row(m, '2027-01-10T11:05:00Z', { dedupe: 'event-3' });
      expect(await deliverRow(at('2027-01-10T11:05:01Z').deps, ever)).toEqual({
        kind: 'suppressed',
        reason: 'once',
      });
    });
  });

  describe('who and which channel a throttle counts (siblings)', () => {
    test("another member's send does not throttle this member", async () => {
      await throttle('N80', { kind: 'once' });
      const [a, b] = [await member(), await member()];
      await row(a, '2027-01-10T10:00:00Z', { sent: '2027-01-10T10:00:00Z' });
      const id = await row(b, '2027-01-10T11:00:00Z');
      expect(await deliverRow(at('2027-01-10T11:00:01Z').deps, id)).toEqual({ kind: 'sent' });
    });

    test('a send on one channel does not throttle another channel', async () => {
      await throttle('N80', { kind: 'once' });
      const m = await member();
      await row(m, '2027-01-10T10:00:00Z', { channel: 'in_app', sent: '2027-01-10T10:00:00Z' });
      const id = await row(m, '2027-01-10T11:00:00Z');
      expect(await deliverRow(at('2027-01-10T11:00:01Z').deps, id)).toEqual({ kind: 'sent' });
    });

    test('a sibling that ended send_outcome_unknown counts as sent', async () => {
      await throttle('N80', { kind: 'once' });
      const m = await member();
      const [unknown] = await owner<{ id: string }[]>`
        INSERT INTO notifications (user_id, template_code, channel, locale, scheduled_for, status,
                                   provider, attempts, error)
        VALUES (${m}, 'N80', 'email', 'en', '2027-01-10T10:00:00Z', 'failed', 'recording', 1,
                ${SEND_OUTCOME_UNKNOWN}) RETURNING id`;
      made.push(unknown!.id);
      const id = await row(m, '2027-01-10T11:00:00Z');
      expect(await deliverRow(at('2027-01-10T11:00:01Z').deps, id)).toEqual({
        kind: 'suppressed',
        reason: 'once',
      });
    });

    test('a non-member: once per sealed address, by its hash', async () => {
      await throttle('N80', { kind: 'once' });
      /** A waitlist e-mail row to `address`, sealed as the worker opens it. */
      const addressRow = async (address: string, created: string, sent?: string) => {
        const refId = crypto.randomUUID();
        const sealed = Buffer.from(
          await cipher.encrypt(RECIPIENT_COLUMN, refId, new TextEncoder().encode(address)),
        );
        const [made_] = await owner<{ id: string }[]>`
          INSERT INTO notifications (template_code, channel, locale, scheduled_for, created_at,
                                     status, sent_at, recipient_kind, recipient_enc,
                                     recipient_hash, recipient_ref_id)
          VALUES ('N80', 'email', 'en', ${created}, ${created}, ${sent ? 'sent' : 'queued'},
                  ${sent ?? null}, 'waitlist', ${sealed},
                  ${createHash('sha256').update(address).digest()}, ${refId})
          RETURNING id`;
        made.push(made_!.id);
        return made_!.id;
      };
      const same = `wait.${run}@example.test`;
      await addressRow(same, '2027-01-10T10:00:00Z', '2027-01-10T10:00:00Z');
      const repeat = await addressRow(same, '2027-01-10T11:00:00Z');
      const other = await addressRow(`wait.${run}.other@example.test`, '2027-01-10T11:00:01Z');
      const now = { ...at('2027-01-10T11:00:05Z').deps, cipher };
      expect(await deliverRow(now, repeat)).toEqual({ kind: 'suppressed', reason: 'once' });
      expect(await deliverRow(now, other)).toEqual({ kind: 'sent' });
    });
  });

  test('a held push that comes due is queued again and ends sent, not unknown', async () => {
    await throttle('N80', { kind: 'batch', window_seconds: 3600 });
    const m = await member();
    await owner`
      INSERT INTO push_tokens (user_id, token, platform, os_permission, is_active)
      VALUES (${m}, ${`ExpoPushToken[thr${run}]`}, 'ios', 'granted', true)`;
    await owner`
      INSERT INTO user_settings (user_id, quiet_hours_enabled) VALUES (${m}, false)`;
    await row(m, '2027-01-10T10:50:00Z', { channel: 'push', sent: '2027-01-10T10:50:00Z' });
    const id = await row(m, '2027-01-10T11:00:00Z', { channel: 'push' });
    const calls: PushMessage[][] = [];
    const push: PushSender = {
      provider: 'expo',
      send: (messages) => {
        calls.push([...messages]);
        return Promise.resolve(messages.map((_, i) => ({ status: 'ok' as const, id: `tk_${i}` })));
      },
    };
    expect(await deliverRow({ ...at('2027-01-10T11:00:01Z').deps, push }, id)).toMatchObject({
      kind: 'held',
      status: 'batched',
    });
    expect(await deliverRow({ ...at('2027-01-10T11:50:01Z').deps, push }, id)).toEqual({
      kind: 'sent',
    });
    expect(calls).toHaveLength(1);
    expect(await state(id)).toMatchObject({ status: 'sent', error: null });
  });

  test('schedule and instant pass through', async () => {
    const m = await member();
    for (const value of [{ kind: 'schedule', days: [0, 7] }, { kind: 'instant' }]) {
      await throttle('N80', value);
      await row(m, '2027-01-10T11:00:00Z', { sent: '2027-01-10T11:00:00Z' });
      const id = await row(m, '2027-01-10T11:00:01Z');
      expect(await deliverRow(at('2027-01-10T11:00:02Z').deps, id)).toEqual({ kind: 'sent' });
    }
  });

  test("a run that cannot get the recipient's lock in time leaves the row as it was", async () => {
    await throttle('N80', { kind: 'once' });
    const m = await member();
    const id = await row(m, '2027-01-10T11:00:00Z');
    const now = at('2027-01-10T11:00:01Z');
    // Another session holds the lock, as a stuck run would.
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    // Its own connection: the suite's owner connection must stay free for the checks below.
    const other = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    const holder = other.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`ntd:${m}`}))`;
      locked();
      await released;
    });
    await isLocked;
    const started = Date.now();
    expect(await deliverRow({ ...now.deps, lockTimeoutMs: 200 }, id)).toEqual({
      kind: 'waiting',
      reason: 'recipient_busy',
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await state(id)).toMatchObject({ status: 'queued', error: null });
    expect(now.emails).toHaveLength(0);
    release();
    await holder;
    await other.end();
    // The next run takes it.
    expect(await deliverRow(now.deps, id)).toEqual({ kind: 'sent' });
  });

  describe('two runs racing on siblings send exactly one (per-recipient lock, TRX-192 (7))', () => {
    /** Records sends, each slow enough that both runs are inside their transactions together. */
    const slow = () => {
      const sent: string[] = [];
      const sender: EmailSender = {
        provider: 'recording',
        send: async (message) => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          sent.push(message.to);
          return { provider: 'recording', providerMessageId: `slow-${sent.length}` };
        },
      };
      return { sent, sender };
    };
    const race = async (deps: DeliveryDeps, ids: string[]) => {
      // Both runs over these rows only (P-1459): the race is the same, and no row another suite
      // has due can be taken in their place.
      const own = { ...deps, onlyNotificationIds: ids };
      const results = await Promise.all([deliverOne(inTx, own), deliverOne(inTx, own)]);
      expect(results.map((r) => r?.id).sort()).toEqual([...ids].sort());
      return Promise.all(ids.map(state));
    };

    test('once: one sent, the other ends once', async () => {
      await throttle('N80', { kind: 'once' });
      const m = await member();
      const ids = [await row(m, '1998-01-01T00:00:00Z'), await row(m, '1998-01-01T00:00:01Z')];
      const { sent, sender } = slow();
      const states = await race(
        { ...at('2027-01-10T11:00:00Z', sender).deps, clock: undefined },
        ids,
      );
      expect(sent).toHaveLength(1);
      expect(states.map((s) => s.status).sort()).toEqual(['sent', 'suppressed']);
      expect(states.find((s) => s.status === 'suppressed')?.error).toBe('once');
    });

    test('batch: one sent, the other folded in or held to the window', async () => {
      await throttle('N80', { kind: 'batch', window_seconds: 3600 });
      const m = await member();
      const ids = [await row(m, '1998-01-01T00:00:00Z'), await row(m, '1998-01-01T00:00:01Z')];
      const { sent, sender } = slow();
      const states = await race(
        { ...at('2027-01-10T11:00:00Z', sender).deps, clock: undefined },
        ids,
      );
      expect(sent).toHaveLength(1);
      expect(states.filter((s) => s.status === 'sent')).toHaveLength(1);
      expect(['suppressed', 'batched']).toContain(states.find((s) => s.status !== 'sent')!.status);
    });
  });
});
