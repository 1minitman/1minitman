import type { SessionMember } from '@/stores/session';
import { destinationFor, routeFor, type Destination } from './guards';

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
  it('opens home on the tabs', () => {
    expect(routeFor({ area: 'home' })).toBe('/specs');
  });

  it('opens the welcome flow at A1 once A5 has a way in (MOD-03-MOB-02)', () => {
    expect(routeFor({ area: 'welcome' })).toBeNull();
    expect(routeFor({ area: 'welcome' }, { emailSignUp: '/email' })).toBe('/welcome/1');
  });

  // GAP-MOD03-91: these screens come with MOD-03-MOB-02 to -07 and MOD-05; each is one line in
  // ROUTES when it lands.
  it.each<Destination>([
    { area: 'onboarding', step: 1 },
    { area: 'account_status', screen: 'H6' },
    { area: 'deletion_pending', screen: 'AS5' },
  ])('has no route yet for %o', (destination) => {
    expect(routeFor(destination)).toBeNull();
  });
});
