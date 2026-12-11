import type { NotificationPreferencesUpdate } from '@1minitman/contracts';
import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../../platform/errors';
import {
  effectiveValue,
  isLocked,
  planChanges,
  preferencesOut,
  pushPermissionOf,
  switchKey,
  type CategoryOffer,
  type MemberChoices,
} from './preferences';

// NT1 rules (MOD-11-API-03; MOD-11 rules 4–6; TRX-190).

const offer = (over: Partial<CategoryOffer> & { key: string }): CategoryOffer => ({
  labelKey: `ncat.${over.key}`,
  isTransactional: false,
  isMarketing: false,
  defaults: { push: true, email: false },
  channels: ['push'],
  required: [],
  ...over,
});

const LIKES = offer({ key: 'likes' });
const GROUPS = offer({ key: 'groups', defaults: { push: false, email: false } });
const NEWS = offer({
  key: 'news',
  isMarketing: true,
  defaults: { push: false, email: false },
  channels: ['push', 'email'],
});
const BILLING = offer({
  key: 'billing',
  isTransactional: true,
  defaults: { push: true, email: true },
  channels: ['push', 'email'],
  required: ['push', 'email'],
});
/** Not transactional, but one template requires e-mail. */
const MIXED = offer({ key: 'mixed', channels: ['push', 'email'], required: ['email'] });
const SERVICE = offer({ key: 'service', isTransactional: true, channels: [] });
/** Transactional with no required channel: locked by the category alone. */
const ACCOUNT = offer({
  key: 'account',
  isTransactional: true,
  defaults: { push: false, email: false },
  channels: ['push', 'email'],
});
const OFFERS = [LIKES, GROUPS, NEWS, BILLING, MIXED, SERVICE, ACCOUNT];

const choices = (over: Partial<MemberChoices> = {}): MemberChoices => ({
  switches: new Map(),
  quietHours: { enabled: true, start: '23:00', end: '07:00' },
  discreetMode: false,
  marketingConsent: false,
  tokenPermissions: [],
  ...over,
});

const refusal = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    if (error instanceof ProblemError) return { code: error.code, details: error.details };
    throw error;
  }
  throw new Error('expected a refusal');
};

describe('pushPermissionOf', () => {
  test('granted or provisional wins, then denied, else not registered', () => {
    expect(pushPermissionOf([])).toBe('not_registered');
    expect(pushPermissionOf(['denied'])).toBe('denied');
    expect(pushPermissionOf(['denied', 'provisional'])).toBe('granted');
    expect(pushPermissionOf(['granted', 'denied'])).toBe('granted');
    expect(pushPermissionOf(['something else'])).toBe('not_registered');
  });
});

describe('isLocked and effectiveValue', () => {
  test('a transactional category is locked on without any required channel (rule 5)', () => {
    expect(ACCOUNT.required).toEqual([]);
    expect(isLocked(ACCOUNT, 'push')).toBe(true);
    expect(isLocked(ACCOUNT, 'email')).toBe(true);
    const off = choices({ switches: new Map([[switchKey('account', 'email'), false]]) });
    expect(effectiveValue(ACCOUNT, 'email', off)).toBe(true);
    expect(
      refusal(() =>
        planChanges(
          OFFERS,
          { preferences: [{ category: 'account', channel: 'push', enabled: false }] },
          choices(),
        ),
      ),
    ).toMatchObject({ code: 'category_locked' });
  });

  test('a transactional category or a required channel is locked and reads on', () => {
    expect(isLocked(BILLING, 'push')).toBe(true);
    expect(isLocked(MIXED, 'email')).toBe(true);
    expect(isLocked(MIXED, 'push')).toBe(false);
    const off = choices({ switches: new Map([[switchKey('billing', 'push'), false]]) });
    expect(effectiveValue(BILLING, 'push', off)).toBe(true);
  });

  test("the member's switch wins over the default; no row is the default (rule 4)", () => {
    expect(effectiveValue(LIKES, 'push', choices())).toBe(true);
    expect(effectiveValue(GROUPS, 'push', choices())).toBe(false);
    const set = choices({
      switches: new Map([
        [switchKey('likes', 'push'), false],
        [switchKey('groups', 'push'), true],
      ]),
    });
    expect(effectiveValue(LIKES, 'push', set)).toBe(false);
    expect(effectiveValue(GROUPS, 'push', set)).toBe(true);
  });

  test('marketing reads on only with the switch and a current consent (rule 6)', () => {
    const on = new Map([[switchKey('news', 'email'), true]]);
    expect(effectiveValue(NEWS, 'email', choices({ switches: on }))).toBe(false);
    expect(effectiveValue(NEWS, 'email', choices({ switches: on, marketingConsent: true }))).toBe(
      true,
    );
    expect(effectiveValue(NEWS, 'push', choices({ marketingConsent: true }))).toBe(false);
  });
});

describe('preferencesOut', () => {
  test('categories in the given order, with their switches and the settings', () => {
    const out = preferencesOut(
      [LIKES, BILLING, SERVICE],
      choices({
        discreetMode: true,
        quietHours: { enabled: false, start: '22:30', end: '06:15' },
        tokenPermissions: ['denied'],
      }),
    );
    expect(out).toEqual({
      categories: [
        {
          key: 'likes',
          label_key: 'ncat.likes',
          is_transactional: false,
          is_marketing: false,
          switches: [{ channel: 'push', enabled: true, locked: false }],
        },
        {
          key: 'billing',
          label_key: 'ncat.billing',
          is_transactional: true,
          is_marketing: false,
          switches: [
            { channel: 'push', enabled: true, locked: true },
            { channel: 'email', enabled: true, locked: true },
          ],
        },
        {
          key: 'service',
          label_key: 'ncat.service',
          is_transactional: true,
          is_marketing: false,
          switches: [],
        },
      ],
      quiet_hours: { enabled: false, start: '22:30', end: '06:15' },
      discreet_mode: true,
      marketing_consent: false,
      push_permission: 'denied',
    });
  });
});

describe('planChanges', () => {
  const current = choices();

  test('returns the rows to write; a locked switch turned on is not stored', () => {
    expect(
      planChanges(
        OFFERS,
        {
          preferences: [
            { category: 'likes', channel: 'push', enabled: false },
            { category: 'billing', channel: 'email', enabled: true },
            { category: 'mixed', channel: 'push', enabled: false },
          ],
        },
        current,
      ),
    ).toEqual([
      { category: 'likes', channel: 'push', enabled: false },
      { category: 'mixed', channel: 'push', enabled: false },
    ]);
    expect(planChanges(OFFERS, { discreet_mode: true }, current)).toEqual([]);
  });

  test('422 for an unknown category, a channel not offered, or the same switch twice', () => {
    expect(
      refusal(() =>
        planChanges(
          OFFERS,
          { preferences: [{ category: 'nope', channel: 'push', enabled: true }] },
          current,
        ),
      ),
    ).toMatchObject({
      code: 'validation',
      details: { errors: [{ path: 'preferences.0.category', code: 'not_allowed' }] },
    });
    expect(
      refusal(() =>
        planChanges(
          OFFERS,
          { preferences: [{ category: 'likes', channel: 'email', enabled: true }] },
          current,
        ),
      ),
    ).toMatchObject({ details: { errors: [{ path: 'preferences.0.channel' }] } });
    expect(
      refusal(() =>
        planChanges(
          OFFERS,
          {
            preferences: [
              { category: 'likes', channel: 'push', enabled: true },
              { category: 'likes', channel: 'push', enabled: false },
            ],
          },
          current,
        ),
      ),
    ).toMatchObject({ details: { errors: [{ path: 'preferences.1' }] } });
  });

  test('422 for quiet hours that start when they end, against the saved times', () => {
    expect(
      refusal(() => planChanges(OFFERS, { quiet_hours: { start: '07:00' } }, current)),
    ).toMatchObject({ details: { errors: [{ path: 'quiet_hours.start' }] } });
    expect(
      refusal(() =>
        planChanges(OFFERS, { quiet_hours: { start: '01:00', end: '01:00' } }, current),
      ),
    ).toMatchObject({ details: { errors: [{ path: 'quiet_hours.end' }] } });
    expect(planChanges(OFFERS, { quiet_hours: { start: '22:00' } }, current)).toEqual([]);
    expect(planChanges(OFFERS, { quiet_hours: { enabled: false } }, current)).toEqual([]);
  });

  test('409 category_locked for turning a locked switch off (rule 5)', () => {
    for (const change of [
      { category: 'billing', channel: 'push', enabled: false },
      { category: 'mixed', channel: 'email', enabled: false },
    ] as const) {
      expect(refusal(() => planChanges(OFFERS, { preferences: [change] }, current))).toMatchObject({
        code: 'category_locked',
      });
    }
  });

  test('403 consent_missing for turning marketing on without consent (rule 6)', () => {
    const on: NotificationPreferencesUpdate = {
      preferences: [{ category: 'news', channel: 'email', enabled: true }],
    };
    expect(refusal(() => planChanges(OFFERS, on, current))).toMatchObject({
      code: 'consent_missing',
    });
    expect(planChanges(OFFERS, on, choices({ marketingConsent: true }))).toEqual([
      { category: 'news', channel: 'email', enabled: true },
    ]);
    const off: NotificationPreferencesUpdate = {
      preferences: [{ category: 'news', channel: 'push', enabled: false }],
    };
    expect(planChanges(OFFERS, off, current)).toEqual([
      { category: 'news', channel: 'push', enabled: false },
    ]);
  });

  test('422 comes before 409, and 409 before 403', () => {
    expect(
      refusal(() =>
        planChanges(
          OFFERS,
          {
            preferences: [
              { category: 'news', channel: 'push', enabled: true },
              { category: 'billing', channel: 'push', enabled: false },
              { category: 'nope', channel: 'push', enabled: true },
            ],
          },
          current,
        ),
      ).code,
    ).toBe('validation');
    expect(
      refusal(() =>
        planChanges(
          OFFERS,
          {
            preferences: [
              { category: 'news', channel: 'push', enabled: true },
              { category: 'billing', channel: 'push', enabled: false },
            ],
          },
          current,
        ),
      ).code,
    ).toBe('category_locked');
  });
});
