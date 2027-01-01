import { describe, expect, test } from 'bun:test';
import {
  ANDROID_PUSH_CHANNELS,
  PUSH_DATA_MAX_BYTES,
  PUSH_DATA_VERSION,
  PUSH_TARGET_KEYS,
  PushDataSchema,
  PushTargetSchema,
  pushInterruptionLevel,
} from './push-data';

// P-1400 (TRX-1175, GAP-STD18-01): the push `data` object, its version, the Android channels
// and the iOS interruption levels (1MM-STD-18 sections 2.2, 2.3 and 5.2).

const id = '01890f4e-7a3b-7c2d-8e4f-0123456789ab';
const other = '01890f4e-7a3b-7c2d-9e4f-0123456789ac';

const templatePush = {
  v: 1,
  notification_id: id,
  template: 'N06',
  deep_link: 'D9-Chat',
  target: { conversation_id: other },
  collapse_key: `chat:${other}`,
  silent: false,
};

describe('PushDataSchema', () => {
  test('version 1', () => {
    expect(PUSH_DATA_VERSION).toBe(1);
  });

  test('a template push, a broadcast and a push with no target or deep link all parse', () => {
    expect(PushDataSchema.safeParse(templatePush).success).toBe(true);
    const broadcast = {
      v: 1,
      notification_id: id,
      broadcast_id: other,
      deep_link: 'D16',
      target: {},
      silent: true,
    };
    expect(PushDataSchema.safeParse(broadcast).success).toBe(true);
    const bare = {
      v: 1,
      notification_id: id,
      template: 'N18',
      deep_link: '',
      target: {},
      silent: false,
    };
    expect(PushDataSchema.safeParse(bare).success).toBe(true);
  });

  test('exactly one of template and broadcast_id', () => {
    const { template: _t, ...neither } = templatePush;
    expect(PushDataSchema.safeParse(neither).success).toBe(false);
    expect(PushDataSchema.safeParse({ ...templatePush, broadcast_id: other }).success).toBe(false);
  });

  test('another version, a missing key or a wrong type is refused', () => {
    expect(PushDataSchema.safeParse({ ...templatePush, v: 2 }).success).toBe(false);
    expect(PushDataSchema.safeParse({ ...templatePush, v: '1' }).success).toBe(false);
    const { silent: _s, ...noSilent } = templatePush;
    expect(PushDataSchema.safeParse(noSilent).success).toBe(false);
    const { target: _g, ...noTarget } = templatePush;
    expect(PushDataSchema.safeParse(noTarget).success).toBe(false);
    expect(PushDataSchema.safeParse({ ...templatePush, notification_id: 'x' }).success).toBe(false);
    expect(PushDataSchema.safeParse({ ...templatePush, template: 'X06' }).success).toBe(false);
  });

  test('no other key: personal content has nowhere to go (rule 1)', () => {
    for (const key of ['name', 'nickname', 'text', 'photo_url', 'email', 'token', 'params']) {
      expect(PushDataSchema.safeParse({ ...templatePush, [key]: 'Zara' }).success).toBe(false);
    }
    expect(
      PushDataSchema.safeParse({
        ...templatePush,
        target: { conversation_id: other, name: 'Zara' },
      }).success,
    ).toBe(false);
  });

  test('target holds ids only, under the known names', () => {
    expect(PUSH_TARGET_KEYS).toEqual([
      'conversation_id',
      'match_id',
      'group_id',
      'meetup_id',
      'intro_id',
    ]);
    const all = Object.fromEntries(PUSH_TARGET_KEYS.map((key) => [key, other]));
    expect(PushTargetSchema.safeParse(all).success).toBe(true);
    expect(PushTargetSchema.safeParse({ group_id: 'Lagos runners' }).success).toBe(false);
  });

  test('a deep link is a screen code, never a URL', () => {
    for (const link of ['https://evil.example', 'D9 Chat', '../x', 'D9-']) {
      expect(PushDataSchema.safeParse({ ...templatePush, deep_link: link }).success).toBe(false);
    }
  });

  test(`the largest data stays under ${PUSH_DATA_MAX_BYTES} bytes (rule 2)`, () => {
    const largest = {
      ...templatePush,
      deep_link: `${'D'.repeat(16)}-${'C'.repeat(24)}-${'E'.repeat(22)}`,
      collapse_key: '\u{1F600}'.repeat(100),
      target: Object.fromEntries(PUSH_TARGET_KEYS.map((key) => [key, other])),
    };
    expect(PushDataSchema.safeParse(largest).success).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(largest)).length).toBeLessThan(
      PUSH_DATA_MAX_BYTES,
    );
    expect(PushDataSchema.safeParse({ ...largest, collapse_key: 'k'.repeat(201) }).success).toBe(
      false,
    );
  });
});

describe('pushInterruptionLevel (section 2.3)', () => {
  test('bypass is time sensitive, quiet delivery passive, anything else active', () => {
    expect(pushInterruptionLevel({ bypassQuietHours: true, silent: false })).toBe('timeSensitive');
    expect(pushInterruptionLevel({ bypassQuietHours: true, silent: true })).toBe('timeSensitive');
    expect(pushInterruptionLevel({ bypassQuietHours: false, silent: true })).toBe('passive');
    expect(pushInterruptionLevel({ bypassQuietHours: false, silent: false })).toBe('active');
  });
});

describe('ANDROID_PUSH_CHANNELS (section 2.2)', () => {
  test('one channel per category, as in the standard', () => {
    expect(ANDROID_PUSH_CHANNELS.map((channel) => channel.id)).toEqual([
      'likes',
      'msgs',
      'groups',
      'daily',
      'news',
      'account',
      'billing',
      'security',
      'service',
    ]);
    for (const channel of ANDROID_PUSH_CHANNELS) {
      expect(channel.nameKey).toBe(`ncat.${channel.id}`);
    }
  });

  test('personal categories hide on the lock screen; quiet ones make no sound', () => {
    const by = Object.fromEntries(ANDROID_PUSH_CHANNELS.map((channel) => [channel.id, channel]));
    for (const key of ['likes', 'msgs', 'groups', 'account', 'billing', 'security']) {
      expect(by[key]?.lockScreenVisibility).toBe('private');
    }
    for (const key of ['daily', 'news']) {
      expect(by[key]).toMatchObject({ importance: 'low', sound: 'none', badge: false });
    }
  });
});
