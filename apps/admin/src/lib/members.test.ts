import { describe, expect, test } from 'vitest';
import {
  BULK_MAX,
  isContactIdentifier,
  isEmailShape,
  activeFilters,
  directoryQuery,
  directoryRequest,
  isExactIdentifier,
  lastEight,
  MEMBER_ORDERS,
  memberSearch,
  pagingOnly,
  tierOf,
  withoutFilter,
} from './members';

// A09's pure parts (MOD-05-ADM-01, P-0688): the URL, the API's query and the search box.

describe('memberSearch: the URL as the API takes it', () => {
  test('keeps every valid filter, lists in the contract order, each value once', () => {
    expect(
      memberSearch({
        q: '  ada  ',
        status: 'banned,active,active,nonsense',
        role: ['SUPER', 'BASIC'],
        plan: 'gold',
        signup_path: 'apple',
        restriction: 'suspended',
        gender: 'woman',
        intention: 'friends,long_term',
        verified: 'true',
        open_reports: false,
        deletion_pending: 'false',
        country: 'gh',
        city: 'Accra',
        onboarding_step: '4',
        signed_up_from: '2026-12-01',
        signed_up_to: '2026-12-18',
        last_active_from: '2026-12-10',
        last_active_to: '2026-12-11',
        order: 'asc',
        limit: '100',
      }),
    ).toEqual({
      q: 'ada',
      status: ['active', 'banned'],
      role: ['BASIC', 'SUPER'],
      plan: ['gold'],
      signup_path: ['apple'],
      restriction: ['suspended'],
      gender: ['woman'],
      intention: ['long_term', 'friends'],
      verified: 'true',
      open_reports: 'false',
      deletion_pending: 'false',
      country: 'GH',
      city: 'Accra',
      onboarding_step: 4,
      signed_up_from: '2026-12-01',
      signed_up_to: '2026-12-18',
      last_active_from: '2026-12-10',
      last_active_to: '2026-12-11',
      order: 'asc',
      limit: 100,
    });
  });

  test('drops what the API would refuse; the default page size and order stay out of the URL', () => {
    expect(
      memberSearch({
        q: '   ',
        status: 'nonsense',
        verified: 'maybe',
        country: 'Ghana',
        onboarding_step: '11',
        signed_up_from: '18/12/2026',
        last_active_to: '2026-02-31x',
        order: 'desc',
        limit: '50',
      }),
    ).toEqual({});
    expect(memberSearch({ limit: '75' })).toEqual({});
    expect(memberSearch({ q: 'x'.repeat(255) })).toEqual({});
  });
});

describe('directoryQuery: the request', () => {
  test('newest first at 50 by default; lists joined; days as whole UTC days; the cursor', () => {
    expect(directoryQuery({})).toEqual({ limit: 50, sort: 'created_at:desc' });
    expect(
      directoryQuery(
        {
          q: 'ada',
          status: ['active', 'banned'],
          verified: 'false',
          onboarding_step: 3,
          signed_up_from: '2026-12-01',
          signed_up_to: '2026-12-18',
          order: 'asc',
          limit: 25,
        },
        'next-page',
      ),
    ).toEqual({
      limit: 25,
      sort: 'created_at:asc',
      q: 'ada',
      status: 'active,banned',
      verified: 'false',
      onboarding_step: 3,
      signed_up_from: '2026-12-01T00:00:00Z',
      signed_up_to: '2026-12-18T23:59:59.999Z',
      cursor: 'next-page',
    });
  });

  test('P-1207: each order in the URL asks for its sort; an unknown order is newest first', () => {
    expect(MEMBER_ORDERS).toEqual({
      asc: 'created_at:asc',
      active_desc: 'last_active_at:desc',
      active_asc: 'last_active_at:asc',
      nickname_asc: 'nickname:asc',
      nickname_desc: 'nickname:desc',
    });
    for (const [order, sort] of Object.entries(MEMBER_ORDERS)) {
      const search = memberSearch({ order });
      expect(search).toEqual({ order });
      expect(directoryQuery(search).sort).toBe(sort);
      // The order is paging, not a filter: "Clear all" keeps it.
      expect(pagingOnly({ ...search, status: ['active'] })).toEqual({ order });
    }
    for (const order of ['desc', 'nickname', 'last_active_at:desc', 'toString', '__proto__']) {
      expect(memberSearch({ order })).toEqual({});
    }
    expect(directoryQuery(memberSearch({ order: 'constructor' })).sort).toBe('created_at:desc');
  });
});

describe('isExactIdentifier: searched at once, however short', () => {
  test('a full id, the last 8 of one, a full email or an E.164 phone', () => {
    for (const value of [
      '0191a2b3-c4d5-7e6f-8a9b-0c1d2e3f4a5b',
      '3f4a5b6c',
      'ada@example.test',
      '+2348012345678',
      '+234 801 234 5678',
    ]) {
      expect({ value, exact: isExactIdentifier(value) }).toEqual({ value, exact: true });
    }
  });

  test('a nickname or a partial email or phone is not (rule 4: the API finds nothing for those)', () => {
    for (const value of ['ad', 'ada@', 'example.test', '0801234', '+23', 'Adaeze']) {
      expect({ value, exact: isExactIdentifier(value) }).toEqual({ value, exact: false });
    }
  });
});

describe('contact identifiers stay out of the URL (review of PR 663)', () => {
  test('a full email or phone is a contact identifier; an id, last-8 id or nickname is not', () => {
    expect(isContactIdentifier('ada@example.test')).toBe(true);
    expect(isContactIdentifier('+234 801 234 5678')).toBe(true);
    expect(isContactIdentifier('0191a2b3-c4d5-7e6f-8a9b-0c1d2e3f4a5b')).toBe(false);
    expect(isContactIdentifier('3f4a5b6c')).toBe(false);
    expect(isContactIdentifier('Adaeze')).toBe(false);
    // Fails closed: not quite an address or a phone, still kept out of the URL.
    for (const value of [
      'a@b.c.',
      'a@.b.c',
      'ada@',
      '+23',
      '08012345678',
      '0801 234 5678',
      'tel 08012345678',
    ]) {
      expect({ value, contact: isContactIdentifier(value) }).toEqual({ value, contact: true });
    }
  });

  test('a nickname with a few digits or an id is not one', () => {
    for (const value of ['ada2024', '12345678', '0801', '12345678-1234-7234-8234-123456789012']) {
      expect({ value, contact: isContactIdentifier(value) }).toEqual({ value, contact: false });
    }
  });

  test('directoryRequest (GAP-MOD05-18): a contact search is a POST body, filters in the query; else a GET', () => {
    expect(directoryRequest({ q: ' ada@example.test ', plan: ['gold'] }, 'c1')).toEqual({
      method: 'POST',
      query: { limit: 50, sort: 'created_at:desc', plan: 'gold', cursor: 'c1' },
      body: { q: 'ada@example.test' },
    });
    const phone = directoryRequest({ q: '+234 801 234 5678' });
    expect(phone).toMatchObject({ method: 'POST', body: { q: '+234 801 234 5678' } });
    expect(JSON.stringify(phone.query)).not.toContain('801');
    expect(directoryRequest({ q: 'Adaeze', order: 'asc' })).toEqual({
      method: 'GET',
      query: { limit: 50, sort: 'created_at:asc', q: 'Adaeze' },
    });
    expect(directoryRequest({})).toEqual({
      method: 'GET',
      query: { limit: 50, sort: 'created_at:desc' },
    });
  });

  test('memberSearch never reads one from the URL either', () => {
    expect(memberSearch({ q: 'ada@example.test' })).toEqual({});
    expect(memberSearch({ q: '+2348012345678' })).toEqual({});
    expect(memberSearch({ q: '3f4a5b6c' })).toEqual({ q: '3f4a5b6c' });
  });
});

describe('isEmailShape: linear, no backtracking (CodeQL)', () => {
  test('the shape of a full address, and what is not one', () => {
    expect(isEmailShape('ada@example.test')).toBe(true);
    expect(isEmailShape('a.b@mail.example.ng')).toBe(true);
    for (const value of [
      'ada',
      'ada@',
      '@example.test',
      'ada@example',
      'ada@.test',
      'ada@test.',
      'a@b@c.d',
      'ada @x.y',
    ]) {
      expect({ value, email: isEmailShape(value) }).toEqual({ value, email: false });
    }
  });

  test('an adversarial input is answered at once', () => {
    const attack = `!@!.${'!.'.repeat(50_000)}`;
    const started = performance.now();
    isEmailShape(attack);
    isContactIdentifier(attack);
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe('chips and clearing', () => {
  test('the chips are the set filters, never the search, the order or the page size', () => {
    const search = memberSearch({ q: 'ada', status: 'banned', country: 'NG', order: 'asc' });
    expect(activeFilters(search)).toEqual(['status', 'country']);
    expect(withoutFilter(search, 'status')).toEqual({ q: 'ada', country: 'NG', order: 'asc' });
    expect(pagingOnly({ ...search, limit: 100 })).toEqual({ order: 'asc', limit: 100 });
    expect(pagingOnly(search)).toEqual({ order: 'asc' });
  });
});

describe('rows', () => {
  test('the last 8 of an id', () => {
    expect(lastEight('0191a2b3-c4d5-7e6f-8a9b-0c1d2e3f4a5b')).toBe('2e3f4a5b');
  });

  test('the tier ring: plan first, then Black Badge once verified', () => {
    expect(tierOf({ plan: 'gold', verified: false })).toBe('gold');
    expect(tierOf({ plan: 'premium', verified: true })).toBe('premium');
    expect(tierOf({ plan: 'free', verified: true })).toBe('black-badge');
    expect(tierOf({ plan: 'free', verified: false })).toBe('basic');
  });

  test('a bulk action takes at most 50 members (admin.bulk_action_max)', () => {
    expect(BULK_MAX).toBe(50);
  });
});
