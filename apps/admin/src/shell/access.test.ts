import type { AdminMe } from '@1minitman/contracts';
import { describe, expect, it } from 'vitest';
import { holdsFrom, homePath, mayOpen, pageAccess, visibleNavigation } from './access';
import type { NavGroup } from './navigation';

const permission = (key: string): AdminMe['permissions'][number] => ({
  key,
  is_sensitive: false,
  requires_reason: false,
  requires_approval: false,
  requires_reauth: false,
  scopes: [{ kind: 'global', value: null }],
});
const role = {
  id: '0191a2b3-c4d5-7e6f-8a9b-000000000001',
  key: 'support',
  name: 'Support',
  scope: { kind: 'global', value: null },
} as const;
const me = (
  keys: string[],
  roles: AdminMe['roles'] = [{ ...role, expires_at: null, is_break_glass: false }],
) => ({
  permissions: keys.map(permission),
  roles,
});

const GROUPS: NavGroup[] = [
  {
    label: 'admin.nav.group_overview',
    items: [
      {
        label: 'admin.nav.overview',
        to: '/overview',
        module: 'A33',
        milestone: 'M8',
        permission: 'analytics.read',
      },
    ],
  },
  {
    label: 'admin.nav.group_admin_and_access',
    items: [
      {
        label: 'admin.nav.access_audit',
        to: '/access/audit',
        module: 'A07',
        milestone: 'M2',
        permission: 'audit.read',
      },
      {
        label: 'admin.nav.access_sessions',
        to: '/access/sessions',
        module: 'A03',
        milestone: 'M2',
        permission: null,
      },
    ],
  },
];

describe('holdsFrom', () => {
  it('answers from the keys GET /me lists', () => {
    const holds = holdsFrom(me(['audit.read']));
    expect(holds('audit.read')).toBe(true);
    expect(holds('analytics.read')).toBe(false);
  });
  it('holds nothing before GET /me has answered', () => {
    expect(holdsFrom(undefined)('audit.read')).toBe(false);
  });
});

describe('mayOpen', () => {
  const item = { permission: 'cases.read', alsoFor: ['network.read'] };
  it('opens for the permission or any one it is also for (A17, P-0795)', () => {
    expect(mayOpen(item, holdsFrom(me(['cases.read'])))).toBe(true);
    expect(mayOpen(item, holdsFrom(me(['network.read'])))).toBe(true);
    expect(mayOpen(item, holdsFrom(me(['audit.read'])))).toBe(false);
    expect(mayOpen({ permission: null }, holdsFrom(me([])))).toBe(true);
  });
  it('shows and opens Risk for an admin holding only network.read (A17, P-0795)', () => {
    const paths = visibleNavigation(holdsFrom(me(['network.read']))).flatMap((group) =>
      group.items.map((item) => item.to),
    );
    expect(paths).toContain('/safety/risk');
    expect(pageAccess('/safety/risk', me(['network.read']))).toBe('open');
    expect(pageAccess('/safety/risk', me(['cases.read']))).toBe('open');
    expect(pageAccess('/safety/risk', me(['audit.read']))).toBe('denied');
  });
});

describe('visibleNavigation', () => {
  it('keeps the items whose view permission is held, and those everyone has', () => {
    const groups = visibleNavigation(holdsFrom(me(['audit.read'])), GROUPS);
    expect(groups.map((group) => group.items.map((item) => item.to))).toEqual([
      ['/access/audit', '/access/sessions'],
    ]);
  });
  it('drops a group left with no item, and never changes the groups it was given', () => {
    const groups = visibleNavigation(holdsFrom(me([])), GROUPS);
    expect(groups.map((group) => group.label)).toEqual(['admin.nav.group_admin_and_access']);
    expect(GROUPS[1]?.items).toHaveLength(2);
  });
  it('reads the console navigation by default', () => {
    expect(visibleNavigation(() => true).length).toBeGreaterThan(0);
  });
});

describe('pageAccess', () => {
  it('opens a page whose view permission is held, and one every admin has', () => {
    expect(pageAccess('/access/audit', me(['audit.read']))).toBe('open');
    expect(pageAccess('/access/sessions', me([]))).toBe('open');
  });
  it('refuses a page whose view permission is not held, and the pages under it', () => {
    expect(pageAccess('/access/audit', me([]))).toBe('denied');
    expect(pageAccess('/access/audit/chain', me([]))).toBe('denied');
    // The sign-in log sits with Sessions & security but needs audit.read (A03e).
    expect(pageAccess('/access/sign-in-log', me([]))).toBe('denied');
    expect(pageAccess('/access/sign-in-log', me(['audit.read']))).toBe('open');
  });
  it('says an account with no role has no access yet, on every page of the navigation', () => {
    expect(pageAccess('/access/sessions', me([], []))).toBe('no-role');
    expect(pageAccess('/overview', me([], []))).toBe('no-role');
  });
  it('leaves pages outside the navigation to the API', () => {
    expect(pageAccess('/account/security', me([], []))).toBe('open');
    expect(pageAccess('/nowhere', me([]))).toBe('open');
  });
});

describe('homePath', () => {
  it('is the first page of the navigation the admin may open', () => {
    expect(homePath(me(['analytics.read']))).toBe('/overview');
    expect(homePath(me(['audit.read']))).toBe('/access/approvals');
  });
  it('is a page every admin has before GET /me answers', () => {
    expect(homePath(undefined)).toBe('/access/approvals');
  });
});
