import type { SessionMember } from '@/stores/session';
import { FALLBACK_ROUTE, destinationFor, routeFor, type Destination } from './guards';

const member = (status: SessionMember['status'], step = 10): SessionMember => ({
  id: '0190a000-0000-7000-8000-000000000216',
  status,
  onboarding_step: step,
  onboarding_completed_at: status === 'onboarding' ? null : '2026-12-01T00:00:00.000Z',
  locale: 'en',
});

describe('destinationFor', () => {
  it.each<[SessionMember['status'], Destination]>([
    ['onboarding', { area: 'onboarding', step: 4 }],
    ['active', { area: 'home' }],
    ['restricted', { area: 'home' }],
    ['suspended', { area: 'account_status', screen: 'H6' }],
    ['banned', { area: 'account_status', screen: 'H6' }],
    ['deletion_pending', { area: 'deletion_pending', screen: 'AS5' }],
    ['deleted', { area: 'welcome' }],
  ])('sends a member who is %s to their destination', (status, destination) => {
    expect(destinationFor(member(status, 4))).toEqual(destination);
  });

  it('sends a device with no session to the welcome flow', () => {
    expect(destinationFor(null)).toEqual({ area: 'welcome' });
  });
});

describe('routeFor', () => {
  it('opens home on the tabs, which is also the fallback', () => {
    expect(routeFor({ area: 'home' })).toBe('/specs');
    expect(FALLBACK_ROUTE).toBe('/specs');
  });

  // MOD-03-MOB-03: the e-mail path's steps, numbered as the API's ONBOARDING_STEPS.
  it.each<[number, string]>([
    [3, '/name'],
    [4, '/password'],
    // MOD-03-MOB-05: C1–C6.
    [5, '/birthday'],
    [6, '/gender'],
    [7, '/interested-in'],
    [8, '/intention'],
    [9, '/rules'],
    [10, '/location'],
  ])('opens onboarding step %i on %s', (step, route) => {
    expect(routeFor({ area: 'onboarding', step })).toBe(route);
  });

  it('opens the welcome flow at A1 once A5 has a way in (MOD-03-MOB-02)', () => {
    expect(routeFor({ area: 'welcome' }, {})).toBeNull();
    expect(routeFor({ area: 'welcome' }, { emailSignUp: '/email' })).toBe('/welcome/1');
    // As shipped (P-0658): sign-in and e-mail sign-up are linked.
    expect(routeFor({ area: 'welcome' })).toBe('/welcome/1');
  });

  // GAP-MOD03-91: these screens come with MOD-03-MOB-02 to -07 and MOD-05; each is one line in
  // ROUTES when it lands.
  it.each<Destination>([
    { area: 'onboarding', step: 1 },
    { area: 'onboarding', step: 2 },
  ])('has no route yet for %o', (destination) => {
    expect(routeFor(destination)).toBeNull();
  });

  it('sends a suspended or banned member to H6 (P-0715, GAP-MOD03-91)', () => {
    expect(routeFor({ area: 'account_status', screen: 'H6' })).toBe('/suspended');
    for (const status of ['suspended', 'banned'] as const) {
      expect(routeFor(destinationFor({ id: 'x', status, onboarding_step: 10 } as never))).toBe(
        '/suspended',
      );
    }
  });

  it('sends a member whose deletion is set to AS5 before home (P-1433, rule 17)', () => {
    expect(routeFor({ area: 'deletion_pending', screen: 'AS5' })).toBe('/deletion-pending');
    expect(
      routeFor(
        destinationFor({ id: 'x', status: 'deletion_pending', onboarding_step: 10 } as never),
      ),
    ).toBe('/deletion-pending');
  });
});
