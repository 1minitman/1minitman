import { describe, expect, test } from 'vitest';
import type { MemberSearch } from './members';
import type { AdminMe } from '@1minitman/contracts';
import {
  isCurrentView,
  searchOfView,
  shareOptions,
  sharedWith,
  viewNameError,
  viewQuery,
} from './saved-views';

// A09's saved views (P-0693, TRX-470): the query a view saves and the search it opens.

const CONTACTS = [
  'ada@example.test',
  'Ada.Lovelace+x@example.test',
  '+2348000000000',
  '+44 20 7946 0000',
];

describe('a saved view never holds a contact identifier (GAP-MOD05-18)', () => {
  test.each(CONTACTS)('saving drops q = %s and keeps the rest', (contact) => {
    const query = viewQuery({ q: contact, status: ['active'], order: 'asc' });
    expect(query).toBe('order=asc&status=active');
    expect(query).not.toContain('q=');
    expect(decodeURIComponent(query)).not.toContain('@');
    expect(decodeURIComponent(query)).not.toContain('+');
  });

  test.each(CONTACTS)('opening an old or hand-written view drops q = %s', (contact) => {
    const query = new URLSearchParams({ q: contact, verified: 'true' }).toString();
    expect(searchOfView(query)).toEqual({ verified: 'true' });
  });

  test('a name or id search is kept', () => {
    expect(searchOfView(viewQuery({ q: 'Ada' }))).toEqual({ q: 'Ada' });
  });
});

describe('the round trip', () => {
  const search: MemberSearch = {
    q: 'Lagos runners',
    status: ['active', 'suspended'],
    plan: ['premium'],
    verified: 'false',
    country: 'NG',
    onboarding_step: 3,
    signed_up_from: '2026-01-01',
    order: 'asc',
    limit: 100,
  };

  test('a view opens the search it saved, lists as a,b, keys in a stable order', () => {
    const query = viewQuery(search);
    expect(query).toBe(
      'country=NG&limit=100&onboarding_step=3&order=asc&plan=premium&q=Lagos+runners&signed_up_from=2026-01-01&status=active%2Csuspended&verified=false',
    );
    expect(searchOfView(query)).toEqual(search);
  });

  test('anything the URL would refuse is not saved; an empty search is an empty query', () => {
    expect(viewQuery({ country: 'nigeria', limit: 7 } as unknown as MemberSearch)).toBe('');
    expect(viewQuery({})).toBe('');
    expect(searchOfView('')).toEqual({});
  });

  test('the current view is the one whose search is shown, whatever the key order', () => {
    expect(isCurrentView('status=active&order=asc', { order: 'asc', status: ['active'] })).toBe(
      true,
    );
    expect(isCurrentView('status=active', { status: ['active', 'banned'] })).toBe(false);
  });
});

describe('the name', () => {
  test('1 to 60 characters, trimmed', () => {
    expect(viewNameError('   ')).toBe('empty');
    expect(viewNameError('x'.repeat(61))).toBe('long');
    expect(viewNameError(` ${'x'.repeat(60)} `)).toBeUndefined();
  });
});

describe('sharing (P-0700, GAP-MOD01-71)', () => {
  const MOD = '0191a2b3-c4d5-7e6f-8a9b-00000000000a';
  const SUPPORT = '0191a2b3-c4d5-7e6f-8a9b-00000000000b';
  const GLASS = '0191a2b3-c4d5-7e6f-8a9b-00000000000c';
  const role = (
    id: string,
    name: string,
    over: Partial<AdminMe['roles'][number]> = {},
  ): AdminMe['roles'][number] => ({
    id,
    key: name.toLowerCase(),
    name,
    scope: { kind: 'global', value: null },
    expires_at: null,
    is_break_glass: false,
    ...over,
  });

  test('each held role once, in order, never a break-glass grant', () => {
    expect(
      shareOptions([
        role(MOD, 'Moderator', { scope: { kind: 'country', value: 'NG' } }),
        role(SUPPORT, 'Support'),
        role(MOD, 'Moderator', { scope: { kind: 'country', value: 'GH' } }),
        role(GLASS, 'Super admin', { is_break_glass: true }),
      ]),
    ).toEqual([
      { id: MOD, name: 'Moderator' },
      { id: SUPPORT, name: 'Support' },
    ]);
    expect(shareOptions([])).toEqual([]);
  });

  test('a shared view names its role while live; paused when the API says the owner lost it; unknown when /me lacks it; private is undefined', () => {
    const options = [{ id: MOD, name: 'Moderator' }];
    expect(sharedWith(MOD, true, options)).toEqual({ kind: 'role', name: 'Moderator' });
    // P-0723: the API's share_active decides, before the role list.
    expect(sharedWith(MOD, false, options)).toEqual({ kind: 'paused' });
    expect(sharedWith(SUPPORT, false, options)).toEqual({ kind: 'paused' });
    expect(sharedWith(SUPPORT, true, options)).toEqual({ kind: 'unknown' });
    expect(sharedWith(null, null, options)).toBeUndefined();
  });
});
