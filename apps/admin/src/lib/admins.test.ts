import { describe, expect, it } from 'vitest';
import {
  ACTIVITY_DAYS,
  ADMIN_TABS,
  activityRange,
  adminTabSearch,
  adminsSearch,
  chipScope,
  countryCode,
  factorKind,
  factorState,
  hasMfaGap,
  inviteState,
  isFiltered,
  lockText,
  mfaText,
  statusBadge,
  whenText,
} from './admins';

const lock = (over: Partial<Parameters<typeof lockText>[0]> = {}) => ({
  locked: false,
  locked_until: null,
  failed_logins: 0,
  lock_reason: null,
  lock_incident_id: null,
  incident_open: false,
  ...over,
});

describe('adminsSearch', () => {
  it('keeps every filter the API takes', () => {
    expect(
      adminsSearch({
        sort: 'display_name:asc',
        status: 'suspended',
        role: 'support_agent',
        country: 'NG',
        mfa_gap: 'true',
        inactive_days: '60',
        q: '  kemi ',
      }),
    ).toEqual({
      sort: 'display_name:asc',
      status: 'suspended',
      role: 'support_agent',
      country: 'NG',
      mfa_gap: 'true',
      inactive_days: '60',
      q: 'kemi',
    });
  });

  it('takes a boolean and a number, as the router reads an address typed by hand', () => {
    expect(adminsSearch({ mfa_gap: true, inactive_days: 60 })).toEqual({
      mfa_gap: 'true',
      inactive_days: '60',
    });
    expect(adminsSearch({ mfa_gap: false, inactive_days: 30 })).toEqual({
      mfa_gap: 'false',
      inactive_days: '30',
    });
    expect(adminsSearch({ mfa_gap: 'false', inactive_days: 90 })).toEqual({
      mfa_gap: 'false',
      inactive_days: '90',
    });
    expect(adminsSearch({ mfa_gap: 1, inactive_days: 45 })).toEqual({});
  });

  it('drops what the API would refuse, and the default sort', () => {
    expect(
      adminsSearch({
        sort: 'created_at:desc',
        status: 'gone',
        role: 'No Caps!',
        country: 'nga',
        mfa_gap: 'yes',
        inactive_days: '45',
        q: '   ',
      }),
    ).toEqual({});
    expect(adminsSearch({ q: 'x'.repeat(255), role: 5 })).toEqual({});
  });
});

describe('isFiltered', () => {
  it('counts filters but not the sort', () => {
    expect(isFiltered({ sort: 'display_name:asc' })).toBe(false);
    expect(isFiltered({})).toBe(false);
    expect(isFiltered({ status: 'invited' })).toBe(true);
  });
});

describe('countryCode', () => {
  it('upper-cases two letters and refuses anything else', () => {
    expect(countryCode(' gh ')).toBe('GH');
    expect(countryCode('Ghana')).toBeUndefined();
  });
});

describe('statusBadge', () => {
  it('gives each status its tone and words', () => {
    expect(statusBadge('active')).toEqual({ tone: 'success', form: 'soft', label: 'Active' });
    expect(statusBadge('suspended')).toMatchObject({ tone: 'warning', label: 'Suspended' });
    expect(statusBadge('invited')).toMatchObject({ form: 'dashed', label: 'Invited' });
    expect(statusBadge('deactivated')).toMatchObject({ tone: 'neutral', label: 'Deactivated' });
  });
});

describe('inviteState', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  it('is pending before the expiry and expired at or after it', () => {
    expect(inviteState({ status: 'invited', invite_expires_at: '2026-12-11T12:00:00Z' }, now)).toBe(
      'pending',
    );
    expect(inviteState({ status: 'invited', invite_expires_at: '2026-12-10T12:00:00Z' }, now)).toBe(
      'expired',
    );
  });
  it('is null for anyone not invited, or with no expiry', () => {
    expect(inviteState({ status: 'active', invite_expires_at: null }, now)).toBeNull();
    expect(inviteState({ status: 'invited', invite_expires_at: null }, now)).toBeNull();
  });
});

describe('mfaText and factorKind', () => {
  it('says the gap first, otherwise how many and which kinds', () => {
    expect(mfaText({ factors: 0, kinds: [], gap: true })).toBe('No second factor');
    expect(mfaText({ factors: 2, kinds: ['webauthn', 'totp'], gap: false })).toBe(
      '2 · Passkey, Authenticator app',
    );
  });
  it('shows an unknown kind as itself', () => {
    expect(factorKind('sms')).toBe('sms');
  });
});

describe('chipScope', () => {
  it('uses the A05 wording, and the raw kind when there is none', () => {
    expect(chipScope({ scope_kind: 'global', scope_value: null })).toBe('Everywhere');
    expect(chipScope({ scope_kind: 'country', scope_value: 'NG' })).toBe('Country: NG');
    expect(chipScope({ scope_kind: 'region', scope_value: 'west' })).toBe('region: west');
  });
});

describe('whenText', () => {
  it('formats a time and says "Never" for none', () => {
    expect(whenText(null)).toBe('Never');
    expect(whenText('2026-12-10T12:00:00Z')).toMatch(/2026/);
  });
});

describe('adminTabSearch', () => {
  it('keeps a known tab and leaves the first one out of the URL', () => {
    expect(ADMIN_TABS[0]).toBe('profile');
    expect(adminTabSearch({ tab: 'security' })).toEqual({ tab: 'security' });
    expect(adminTabSearch({ tab: 'profile' })).toEqual({});
    expect(adminTabSearch({ tab: 'other' })).toEqual({});
  });
});

describe('activityRange', () => {
  it('is the 30 days up to now', () => {
    const now = new Date('2026-12-10T12:00:00Z');
    const range = activityRange(now);
    expect(range.to).toBe(now);
    expect(now.getTime() - range.from.getTime()).toBe(ACTIVITY_DAYS * 86_400_000);
  });
});

describe('factorState and lockText', () => {
  it('names a revoked and a live factor', () => {
    expect(factorState({ revoked_at: '2026-12-01T00:00:00Z' })).toBe('Revoked');
    expect(factorState({ revoked_at: null })).toBe('In use');
  });
  it('names an open lock, a timed lock and a held one', () => {
    expect(lockText(lock())).toBe('Not locked');
    expect(lockText(lock({ locked: true, locked_until: '2026-12-10T12:00:00Z' }))).toMatch(
      /^Locked until /,
    );
    expect(lockText(lock({ locked: true }))).toBe('Locked until an admin unlocks it');
  });
});

describe('hasMfaGap', () => {
  it('is true when any admin has no live second factor', () => {
    const ok = { mfa: { factors: 1, kinds: ['totp'], gap: false } };
    expect(hasMfaGap([ok])).toBe(false);
    expect(hasMfaGap([ok, { mfa: { factors: 0, kinds: [], gap: true } }])).toBe(true);
  });
});
