import { describe, expect, test } from 'bun:test';
import { PushDataSchema } from '@1minitman/contracts';
import {
  ANDROID_CHANNELS_FROM_APP_VERSION,
  androidChannelFor,
  appVersionAtLeast,
  inQuietHours,
  pushDataOf,
  pushIsSilent,
  ticketsOutcome,
} from './push';

// Pure rules of push delivery (MOD-11-WRK-02a; MOD-11 rules 7, 12; TRX-191).

describe('inQuietHours', () => {
  test('a window across midnight: the start is inside, the end is not', () => {
    for (const time of ['23:00', '23:59', '00:00', '03:30', '06:59']) {
      expect({ time, quiet: inQuietHours(time, '23:00', '07:00') }).toEqual({ time, quiet: true });
    }
    for (const time of ['07:00', '12:00', '22:59']) {
      expect({ time, quiet: inQuietHours(time, '23:00', '07:00') }).toEqual({ time, quiet: false });
    }
  });

  test('a window within one day', () => {
    expect(inQuietHours('13:00', '12:30', '14:00')).toBe(true);
    expect(inQuietHours('12:29', '12:30', '14:00')).toBe(false);
    expect(inQuietHours('14:00', '12:30', '14:00')).toBe(false);
  });

  test('seconds in the stored times are ignored; an empty window holds nothing', () => {
    expect(inQuietHours('23:30', '23:00:00', '07:00:00')).toBe(true);
    expect(inQuietHours('08:00', '08:00', '08:00')).toBe(false);
  });
});

describe('pushIsSilent', () => {
  const quiet = { enabled: true, start: '23:00', end: '07:00' };

  test('inside quiet hours a push is silent; outside it is not (rule 7)', () => {
    expect(pushIsSilent({ ...quiet, localTime: '01:00' }, false)).toBe(true);
    expect(pushIsSilent({ ...quiet, localTime: '12:00' }, false)).toBe(false);
  });

  test('a template that bypasses quiet hours is never silent (rule 8)', () => {
    expect(pushIsSilent({ ...quiet, localTime: '01:00' }, true)).toBe(false);
    expect(pushIsSilent({ ...quiet, localTime: null }, true)).toBe(false);
  });

  test('quiet hours off: never silent; no known time zone: silent, the safe side', () => {
    expect(pushIsSilent({ ...quiet, enabled: false, localTime: '01:00' }, false)).toBe(false);
    expect(pushIsSilent({ ...quiet, enabled: false, localTime: null }, false)).toBe(false);
    expect(pushIsSilent({ ...quiet, localTime: null }, false)).toBe(true);
  });
});

describe('ticketsOutcome', () => {
  test('sent when one device took it, with that ticket as the message id', () => {
    expect(
      ticketsOutcome([
        { status: 'error', error: 'device_not_registered' },
        { status: 'ok', id: 'tk_2' },
        { status: 'ok', id: 'tk_3' },
      ]),
    ).toEqual({ status: 'sent', id: 'tk_2' });
  });

  test('failed with the first refusal when no device took it', () => {
    expect(
      ticketsOutcome([
        { status: 'error', error: 'message_too_big' },
        { status: 'error', error: 'device_not_registered' },
      ]),
    ).toEqual({ status: 'failed', error: 'push_message_too_big' });
    expect(ticketsOutcome([])).toEqual({ status: 'failed', error: 'push_no_ticket' });
  });
});

// P-1400 (TRX-1175, GAP-STD18-01): the payload of a push.

const id = '01890f4e-7a3b-7c2d-8e4f-0123456789ab';
const conversation = '01890f4e-7a3b-7c2d-9e4f-0123456789ac';
const campaign = '01890f4e-7a3b-7c2d-ae4f-0123456789ad';
const row = {
  id,
  templateCode: 'N06' as string | null,
  broadcastId: null as string | null,
  deepLink: 'D9-Chat',
  collapseKey: `chat:${conversation}` as string | null,
  params: {} as Record<string, unknown>,
};

describe('pushDataOf', () => {
  test('a template push: ids and codes, valid to the contract', () => {
    const data = pushDataOf(
      { ...row, params: { conversation_id: conversation, nickname: 'Zara', count: 2 } },
      false,
    );
    expect(data).toEqual({
      v: 1,
      notification_id: id,
      template: 'N06',
      deep_link: 'D9-Chat',
      target: { conversation_id: conversation },
      collapse_key: `chat:${conversation}`,
      silent: false,
    });
    expect(PushDataSchema.safeParse(data).success).toBe(true);
  });

  test('params never leave except target ids that are ids', () => {
    const data = pushDataOf(
      { ...row, params: { group_id: 'Lagos runners', match_id: conversation, email: 'a@b.c' } },
      true,
    );
    expect(data.target).toEqual({ match_id: conversation });
    expect(JSON.stringify(data)).not.toContain('Lagos');
    expect(JSON.stringify(data)).not.toContain('a@b.c');
    expect(data.silent).toBe(true);
  });

  test('a broadcast names its campaign; a link that is not a screen code goes empty', () => {
    for (const deepLink of ['https://example.com/x', '/newsletter/confirm?token=:token', '']) {
      const data = pushDataOf(
        { ...row, templateCode: null, broadcastId: campaign, deepLink, collapseKey: null },
        false,
      );
      expect(data).toEqual({
        v: 1,
        notification_id: id,
        broadcast_id: campaign,
        deep_link: '',
        target: {},
        silent: false,
      });
      expect(PushDataSchema.safeParse(data).success).toBe(true);
    }
  });

  test('a collapse key over the bound stays on the server', () => {
    const data = pushDataOf({ ...row, collapseKey: 'k'.repeat(201) }, false);
    expect(data.collapse_key).toBeUndefined();
    expect(PushDataSchema.safeParse(data).success).toBe(true);
  });
});

describe('androidChannelFor', () => {
  test('no channel is sent until the app creating them ships', () => {
    expect(ANDROID_CHANNELS_FROM_APP_VERSION).toBeNull();
    expect(androidChannelFor({ platform: 'android', appVersion: '9.9.9' }, 'msgs')).toBeUndefined();
  });

  test('from a version on: Android devices at or past it get the category key', () => {
    const at = (platform: string, appVersion: string | null) =>
      androidChannelFor({ platform, appVersion }, 'msgs', '1.4.0');
    expect(at('android', '1.4.0')).toBe('msgs');
    expect(at('android', '1.10.2')).toBe('msgs');
    expect(at('android', '2')).toBe('msgs');
    expect(at('android', '1.3.9')).toBeUndefined();
    expect(at('android', null)).toBeUndefined();
    expect(at('android', '1.4.0-beta')).toBeUndefined();
    expect(at('ios', '9.0.0')).toBeUndefined();
  });

  test('versions compare part by part, missing parts as zero', () => {
    expect(appVersionAtLeast('1.4', '1.4.0')).toBe(true);
    expect(appVersionAtLeast('1.4.0', '1.4.1')).toBe(false);
    expect(appVersionAtLeast(' 1.5 ', '1.4.9')).toBe(true);
    expect(appVersionAtLeast('1.5', 'x')).toBe(false);
  });
});
