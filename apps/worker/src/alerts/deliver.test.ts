import { describe, expect, test } from 'bun:test';
import { alertChannelsFromEnv, chatChannel, warnOffChannels, type Fetch } from './channels';
import {
  ALERT_DEFAULT_LINK,
  ALERT_TYPES,
  alertMessage,
  groupAlerts,
  isExternal,
  type AlertRow,
} from './deliver';

// External alerts without a database (P-1087, TRX-863): grouping, the allow-list, the words of a
// message, the channels the settings make, and the one startup warning. The pass itself, on
// PostgreSQL, is in deliver.integration.test.ts.

const T = 1_798_286_400_000_000n; // 2026-12-26T12:00:00Z in microseconds
const row = (over: Partial<AlertRow> = {}): AlertRow => ({
  type: 'chain.broken',
  priority: 1,
  link: '/audit',
  dedupe_key: 'chain.broken:run-a',
  micros: T.toString(),
  ...over,
});

describe('grouping (one event per type and dedupe key, not per admin)', () => {
  test('rows of one type and key are one event, counting the admins', () => {
    const events = groupAlerts([row(), row(), row()]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'chain.broken',
      recipients: 3,
      priority: 1,
      link: '/audit',
      at: '2026-12-26T12:00:00.000Z',
    });
  });

  test('another key or another type is another event; events come oldest first', () => {
    const events = groupAlerts([
      row({ dedupe_key: 'chain.broken:run-b', micros: (T + 5n).toString() }),
      row(),
      row({ type: 'job.failed', priority: 2, micros: (T + 1n).toString() }),
    ]);
    expect(events.map((e) => [e.type, e.recipients])).toEqual([
      ['chain.broken', 1],
      ['job.failed', 1],
      ['chain.broken', 1],
    ]);
    expect(new Set(events.map((e) => e.id)).size).toBe(3);
  });

  test('a row without a dedupe key groups with the rows of its instant only', () => {
    const events = groupAlerts([
      row({ dedupe_key: null }),
      row({ dedupe_key: null }),
      row({ dedupe_key: null, micros: (T + 1n).toString() }),
    ]);
    expect(events.map((e) => e.recipients)).toEqual([2, 1]);
  });

  test('a link that is not a console path falls back to the notifications page', () => {
    for (const link of [null, 'https://elsewhere.example/x', '//elsewhere.example/x', 'audit']) {
      expect(groupAlerts([row({ link })])[0]!.link).toBe(ALERT_DEFAULT_LINK);
    }
  });
});

describe('the allow-list', () => {
  test('priority 1 always; job.failed and the two safety alerts whatever their priority', () => {
    expect(isExternal({ type: 'anything.at_all', priority: 1 })).toBe(true);
    for (const type of [
      'job.failed',
      'safety.escalation_unacknowledged',
      'safety.checkin_not_escalated',
    ]) {
      expect(ALERT_TYPES).toContain(type);
      expect(isExternal({ type, priority: 2 })).toBe(true);
    }
    expect(isExternal({ type: 'approval.decided', priority: 2 })).toBe(false);
    expect(isExternal({ type: 'vendor.recovered', priority: 2 })).toBe(false);
    expect(ALERT_TYPES).toHaveLength(3);
  });
});

describe('the message', () => {
  test('type, priority, admins, time and the console link; nothing else', () => {
    const [event] = groupAlerts([row(), row()]);
    const message = alertMessage(event!, {
      appEnv: 'staging',
      consoleOrigin: 'https://admin.example.test',
    });
    expect(message).toEqual({
      subject: '[1minitman staging] chain.broken (priority 1)',
      text: [
        '1minitman staging alert: chain.broken',
        'Priority: 1 (1 is high)',
        'Admins notified: 2',
        'Raised at: 2026-12-26T12:00:00.000Z',
        'Open the console: https://admin.example.test/audit',
      ].join('\n'),
    });
    expect(alertMessage(event!, { appEnv: 'local' }).text).toContain('Open the console: /audit');
  });
});

describe('the channels the settings make', () => {
  const mail = {
    ALERTS_EMAIL_TO: 'oncall@example.test',
    RESEND_API_KEY: 're_synthetic',
    EMAIL_FROM: '1minitman <no-reply@example.test>',
  };

  test('nothing set: no channel, and each is off with the names it lacks', () => {
    const made = alertChannelsFromEnv({});
    expect(made.channels).toEqual([]);
    expect(made.off).toEqual([
      { channel: 'email', missing: ['ALERTS_EMAIL_TO', 'RESEND_API_KEY', 'ALERTS_EMAIL_FROM'] },
      { channel: 'chat', missing: ['ALERTS_CHAT_WEBHOOK_URL'] },
    ]);
  });

  test('e-mail with the alias, the Resend key and EMAIL_FROM; chat with its URL', () => {
    const made = alertChannelsFromEnv({
      ...mail,
      ALERTS_CHAT_WEBHOOK_URL: 'https://chat.example.test/hook',
    });
    expect(made.channels.map((c) => c.name)).toEqual(['email', 'chat']);
    expect(made.off).toEqual([]);
    const blankAlias = alertChannelsFromEnv({ ...mail, ALERTS_EMAIL_TO: '  ' });
    expect(blankAlias.channels).toEqual([]);
    expect(blankAlias.off[0]).toEqual({ channel: 'email', missing: ['ALERTS_EMAIL_TO'] });
  });

  test('ALERTS_EMAIL_FROM is the sender when set, else EMAIL_FROM', async () => {
    const froms: unknown[] = [];
    const resendFetch = ((_url: string, init: RequestInit) => {
      froms.push((JSON.parse(String(init.body)) as { from: unknown }).from);
      return Promise.resolve(Response.json({ id: 'msg-1' }));
    }) as unknown as typeof fetch;
    const [event] = groupAlerts([row()]);
    const message = alertMessage(event!, { appEnv: 'test' });
    for (const env of [mail, { ...mail, ALERTS_EMAIL_FROM: 'Alerts <alerts@example.test>' }]) {
      const [email] = alertChannelsFromEnv(env, { resendFetch }).channels;
      await email!.send(event!, message);
    }
    expect(froms).toEqual([mail.EMAIL_FROM, 'Alerts <alerts@example.test>']);
  });

  test('the chat webhook gets a JSON { text } POST; a non-2xx answer is a failure', async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    let status = 200;
    const fetcher: Fetch = (url, init) => {
      sent.push({ url, init });
      return Promise.resolve(new Response(null, { status }));
    };
    const chat = chatChannel('https://chat.example.test/hook', { fetcher, timeoutMs: 1000 });
    const [event] = groupAlerts([row()]);
    const message = alertMessage(event!, { appEnv: 'test' });
    await chat.send(event!, message);
    expect(sent[0]!.url).toBe('https://chat.example.test/hook');
    expect(sent[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(sent[0]!.init.body))).toEqual({ text: message.text });
    status = 500;
    await expect(chat.send(event!, message)).rejects.toThrow('chat webhook answered 500');
  });
});

describe('the startup warning', () => {
  test('outside local, once per channel that is off, naming what it lacks; never in local', () => {
    const off = alertChannelsFromEnv({}).off;
    const lines: [string, Record<string, unknown>][] = [];
    const warn = (message: string, fields: Record<string, unknown>) =>
      lines.push([message, fields]);
    expect(warnOffChannels('local', off, warn)).toBe(0);
    expect(lines).toEqual([]);
    expect(warnOffChannels('staging', off, warn)).toBe(2);
    expect(lines).toEqual([
      [
        'external alerts by email are off',
        { missing: ['ALERTS_EMAIL_TO', 'RESEND_API_KEY', 'ALERTS_EMAIL_FROM'] },
      ],
      ['external alerts by chat are off', { missing: ['ALERTS_CHAT_WEBHOOK_URL'] }],
    ]);
  });
});
