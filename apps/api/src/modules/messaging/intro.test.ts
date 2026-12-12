import { describe, expect, test } from 'bun:test';
import {
  configCount,
  configInt,
  DEFAULT_INTRO_SECONDS,
  introSeconds,
  messageOpen,
  openRefusal,
  sideOf,
  textLength,
  type IntroState,
} from './domain/intro';
import {
  INTRO_PRESENCE_SECONDS,
  introPresenceKey,
  redisIntroPresence,
} from './infrastructure/intro-store';

// The intro open and message rules without a database (MOD-08-API-03, P-0446, TRX-247).

const NOW = new Date('2027-03-01T12:00:00Z');
const later = new Date('2027-03-01T13:00:00Z');
const earlier = new Date('2027-03-01T11:00:00Z');
const base: IntroState = {
  user_a: 'a',
  user_b: 'b',
  status: 'waiting',
  expires_at: later,
  ends_at: null,
  untimed: false,
};

describe('intro open and message rules', () => {
  test('the caller’s side, or none for a non-participant', () => {
    expect(sideOf(base, 'a')).toBe('a');
    expect(sideOf(base, 'b')).toBe('b');
    expect(sideOf(base, 'c')).toBeNull();
  });

  test('opening: decided and expired are refused; waiting inside the window, live and ended open', () => {
    expect(openRefusal({ ...base, status: 'decided' }, NOW)).toBe('already_decided');
    expect(openRefusal({ ...base, status: 'expired' }, NOW)).toBe('expired');
    expect(openRefusal({ ...base, expires_at: earlier }, NOW)).toBe('expired');
    expect(openRefusal({ ...base, expires_at: NOW }, NOW)).toBe('expired');
    expect(openRefusal(base, NOW)).toBeNull();
    // Once started, the start window no longer applies.
    expect(openRefusal({ ...base, status: 'live', expires_at: earlier }, NOW)).toBeNull();
    expect(openRefusal({ ...base, status: 'ended', expires_at: earlier }, NOW)).toBeNull();
  });

  test('the message goes in only while live and before the timer runs out (untimed: while live)', () => {
    expect(messageOpen({ ...base, status: 'live', ends_at: later }, NOW)).toBe(true);
    expect(messageOpen({ ...base, status: 'live', ends_at: earlier }, NOW)).toBe(false);
    expect(messageOpen({ ...base, status: 'live', ends_at: NOW }, NOW)).toBe(false);
    expect(messageOpen({ ...base, status: 'live', ends_at: null }, NOW)).toBe(false);
    expect(messageOpen({ ...base, status: 'live', untimed: true }, NOW)).toBe(true);
    for (const status of ['waiting', 'ended', 'decided', 'expired']) {
      expect(messageOpen({ ...base, status, untimed: true, ends_at: later }, NOW)).toBe(false);
    }
  });

  test('intro.seconds within the column’s 30–300, else the seeded 60', () => {
    expect(introSeconds(90)).toBe(90);
    expect(introSeconds(10)).toBe(30);
    expect(introSeconds(900)).toBe(300);
    for (const bad of [null, '60', 4.5]) expect(introSeconds(bad)).toBe(DEFAULT_INTRO_SECONDS);
    expect(configInt(280, 1)).toBe(280);
    for (const bad of [0, -1, 2.5, 'x', null]) expect(configInt(bad, 7)).toBe(7);
  });

  test('text length counts what the member sees', () => {
    expect(textLength('hello')).toBe(5);
    expect(textLength('👋🏽 hi')).toBe(4);
    expect(textLength('é')).toBe(1);
  });

  test('presence: SET with a 120 s expiry, read with EXISTS', async () => {
    const sent: string[][] = [];
    const presence = redisIntroPresence({
      send: (command, args) => {
        sent.push([command, ...args]);
        return Promise.resolve(command === 'EXISTS' ? (args[0]!.endsWith(':b') ? 1 : 0) : 'OK');
      },
    });
    await presence.mark('s', 'a');
    expect(await presence.isPresent('s', 'b')).toBe(true);
    expect(await presence.isPresent('s', 'c')).toBe(false);
    expect(sent).toEqual([
      ['SET', 'intro:presence:s:a', '1', 'EX', String(INTRO_PRESENCE_SECONDS)],
      ['EXISTS', 'intro:presence:s:b'],
      ['EXISTS', 'intro:presence:s:c'],
    ]);
    expect(INTRO_PRESENCE_SECONDS).toBe(120);
    expect(introPresenceKey('x', 'y')).toBe('intro:presence:x:y');
  });

  test('a count setting may be zero; anything not a whole number of zero or more falls back', () => {
    expect(configCount(0, 100)).toBe(0);
    expect(configCount(7, 100)).toBe(7);
    for (const bad of [-1, 2.5, '3', null]) expect(configCount(bad, 100)).toBe(100);
  });
});
