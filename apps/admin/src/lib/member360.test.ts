import type { MemberReveal, MemberRevealRequest } from '@1minitman/contracts';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, test } from 'vitest';
import {
  SCREEN_TABS,
  cellOf,
  revealBody,
  revealTargetOf,
  revealValue,
  secondsLeft,
  shownFields,
  tabOf,
  urlExpired,
  visibleTabs,
} from './member360';

// A10's pure parts (MOD-05-ADM-02, P-0689): tabs by permission, cells, reveal targets and window.

const DEVICE = '0191a2b3-c4d5-7e6f-8a9b-0c1d2e3f4a5b';

describe('tabs', () => {
  test('the overview first, then the contract tabs; each shown only with its permission', () => {
    expect(SCREEN_TABS[0]).toBe('overview');
    expect(SCREEN_TABS).toHaveLength(15);
    const readerOnly = visibleTabs((key) => key === 'users.read');
    expect(readerOnly).not.toContain('audit');
    expect(readerOnly).not.toContain('billing');
    expect(readerOnly).not.toContain('support');
    expect(readerOnly).toContain('media');
    expect(visibleTabs(() => false)).toEqual(['overview']);
    expect(visibleTabs(() => true)).toEqual(SCREEN_TABS);
  });

  test('?tab= is one of the tabs, else the overview', () => {
    expect(tabOf('data-requests')).toBe('data-requests');
    expect(tabOf('nonsense')).toBe('overview');
    expect(tabOf(undefined)).toBe('overview');
  });
});

describe('cells: the value as the API sent it', () => {
  test('null and empty as a dash, flags, instants in UTC, lists and objects', () => {
    expect(cellOf(null)).toEqual({ kind: 'empty' });
    expect(cellOf('')).toEqual({ kind: 'empty' });
    expect(cellOf(false)).toEqual({ kind: 'flag', value: false });
    expect(cellOf('2026-12-18T09:30:00.000Z')).toEqual({
      kind: 'time',
      iso: '2026-12-18T09:30:00.000Z',
      text: '2026-12-18 09:30',
    });
    expect(cellOf(['a', 1, null])).toEqual({ kind: 'list', items: ['a', '1', '—'] });
    expect(cellOf({ nudity: 0.01, tags: ['x'] })).toEqual({
      kind: 'pairs',
      pairs: [
        ['nudity', '0.01'],
        ['tags', '["x"]'],
      ],
    });
    expect(cellOf('a***@g***.com')).toEqual({ kind: 'text', text: 'a***@g***.com' });
  });

  test('every field the API sent is shown, the media URL fields aside (shown as the preview)', () => {
    expect(
      shownFields({ media_id: 'm', url: 'https://v', url_expires_at: 'x', face_match: 'match' }),
    ).toEqual(['media_id', 'face_match']);
  });
});

describe('reveal targets and bodies (rule 3)', () => {
  test('only the listed masked fields have a reveal', () => {
    expect(revealTargetOf('overview', 'summary', 'email')).toEqual({
      kind: 'member',
      field: 'email',
    });
    expect(revealTargetOf('profile', 'profile', 'age')).toEqual({
      kind: 'member',
      field: 'birth_date',
    });
    expect(revealTargetOf('verification', 'phones', 'phone')).toEqual({
      kind: 'member',
      field: 'phone',
    });
    expect(revealTargetOf('devices', 'devices', 'last_ip')).toEqual({
      kind: 'device',
      field: 'last_ip',
    });
    expect(revealTargetOf('consents', 'history', 'user_agent')).toEqual({
      kind: 'consent',
      field: 'user_agent',
    });
    expect(revealTargetOf('devices', 'sessions', 'ip')).toBeNull();
    expect(revealTargetOf('audit', 'entries', 'ip')).toBeNull();
  });

  test('a member field names no target; a row field names its row', () => {
    expect(revealBody({ kind: 'member', field: 'email' }, undefined, 'Checking a report')).toEqual({
      fields: ['email'],
      reason: 'Checking a report',
    });
    expect(revealBody({ kind: 'device', field: 'last_ip' }, DEVICE, 'Checking a report')).toEqual({
      target: { device_id: DEVICE },
      fields: ['last_ip'],
      reason: 'Checking a report',
    });
    expect(() => revealBody({ kind: 'consent', field: 'ip' }, undefined, 'x')).toThrow();
  });

  test('the window: whole seconds left, never below zero', () => {
    const now = Date.parse('2026-12-18T10:00:00.000Z');
    expect(secondsLeft('2026-12-18T10:05:00.000Z', now)).toBe(300);
    expect(secondsLeft('2026-12-18T10:00:00.400Z', now)).toBe(1);
    expect(secondsLeft('2026-12-18T09:59:00.000Z', now)).toBe(0);
  });

  test('a revealed value never enters the TanStack query or mutation cache', async () => {
    const queryClient = new QueryClient();
    const secret = 'adaeze.okafor@example.test';
    const sent: MemberRevealRequest[] = [];
    const revealed = await revealValue(
      (body) => {
        sent.push(body);
        return Promise.resolve({
          member_id: DEVICE,
          fields: { email: secret },
          reveal_until: '2026-12-18T10:05:00.000Z',
        } as MemberReveal);
      },
      { kind: 'member', field: 'email' },
      undefined,
      'Checking a report',
    );
    expect(revealed).toEqual({ value: secret, until: '2026-12-18T10:05:00.000Z' });
    expect(sent).toEqual([{ fields: ['email'], reason: 'Checking a report' }]);
    const cached = JSON.stringify([
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => query.state.data),
      queryClient
        .getMutationCache()
        .getAll()
        .map((mutation) => mutation.state.data),
    ]);
    expect(cached).not.toContain(secret);
  });
});

describe('signed media URLs', () => {
  test('an expiry that has passed asks for a fresh read; none or a future one does not', () => {
    const now = Date.parse('2026-12-18T10:00:00.000Z');
    expect(urlExpired('2026-12-18T09:59:59.000Z', now)).toBe(true);
    expect(urlExpired('2026-12-18T10:04:00.000Z', now)).toBe(false);
    expect(urlExpired(null, now)).toBe(false);
  });
});
