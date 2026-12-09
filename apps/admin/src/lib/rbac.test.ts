import { describe, expect, it } from 'vitest';
import {
  adminName,
  domainName,
  filterRoles,
  groupByDomain,
  holdersText,
  hoursLeft,
  limitText,
  permissionChange,
  queueName,
  roleRequests,
  rolesByPermission,
  scopeText,
  shortId,
  sortRoles,
  type Approval,
  type RoleMatrix,
} from './rbac';

const role = (name: string, change: Partial<Parameters<typeof filterRoles>[0][number]> = {}) => ({
  name,
  key: name.toLowerCase().replace(/ /g, '_'),
  is_system: true,
  archived_at: null as string | null,
  ...change,
});

const approval = (change: Partial<Approval> = {}): Approval => ({
  id: '00000000-0000-4000-8000-00000000a5c9',
  permission_key: 'roles.manage',
  action: 'role.permissions.set',
  target_type: 'admin_role',
  target_id: 'role-1',
  payload: { before: { permissions: ['cases.read'] }, after: { permissions: ['cases.read'] } },
  reason: 'Night shift cover',
  requested_by: 'admin-1',
  requested_at: '2026-11-14T09:00:00.000Z',
  status: 'pending',
  decided_by: null,
  decided_at: null,
  decision_note: null,
  executed_at: null,
  execution_error: null,
  expires_at: '2026-11-17T09:00:00.000Z',
  approver_id: null,
  ...change,
});

describe('domains', () => {
  it('names a known domain and shows an unknown one by key', () => {
    expect(domainName('safety')).toBe('Trust & Safety');
    expect(domainName('later')).toBe('later');
  });

  it('groups in the order of Appendix A, unknown domains last by key', () => {
    const groups = groupByDomain([
      { domain: 'privacy', key: 'a' },
      { domain: 'zeta', key: 'b' },
      { domain: 'access', key: 'c' },
      { domain: 'alpha', key: 'd' },
      { domain: 'access', key: 'e' },
    ]);
    expect(groups.map((group) => group.domain)).toEqual(['access', 'privacy', 'alpha', 'zeta']);
    expect(groups[0]?.items.map((item) => item.key)).toEqual(['c', 'e']);
  });
});

describe('roles', () => {
  it('puts system roles first, each part by name', () => {
    const sorted = sortRoles([
      role('Zed', { is_system: false }),
      role('Support'),
      role('Admin'),
      role('Abuja night', { is_system: false }),
    ]);
    expect(sorted.map((item) => item.name)).toEqual(['Admin', 'Support', 'Abuja night', 'Zed']);
  });

  it('filters by name or key, type and status', () => {
    const roles = [
      role('Reviewer'),
      role('Lagos night reviewer', { is_system: false }),
      role('Ghana reviewer', { is_system: false, archived_at: '2026-11-02T00:00:00.000Z' }),
    ];
    const names = (filter: Parameters<typeof filterRoles>[1]) =>
      filterRoles(roles, filter).map((item) => item.name);
    expect(names({ search: ' REVIEW ', type: 'all', status: 'any' })).toHaveLength(3);
    expect(names({ search: 'lagos_night', type: 'all', status: 'any' })).toEqual([
      'Lagos night reviewer',
    ]);
    expect(names({ search: '', type: 'system', status: 'any' })).toEqual(['Reviewer']);
    expect(names({ search: '', type: 'custom', status: 'retired' })).toEqual(['Ghana reviewer']);
    expect(names({ search: '', type: 'custom', status: 'active' })).toEqual([
      'Lagos night reviewer',
    ]);
  });

  it('shows holders against the limit when there is one', () => {
    expect(holdersText({ holders: 2, max_holders: 2 })).toBe('2 of max 2');
    expect(holdersText({ holders: 1, max_holders: null })).toBe('1');
  });
});

describe('scopes', () => {
  it.each([
    [['global'], 'Everywhere only'],
    [['global', 'own'], 'Everywhere only'],
    [['global', 'country'], 'Country'],
    [['global', 'country', 'city'], 'Country or city'],
    [['global', 'city', 'queue', 'country'], 'Country, city or queue'],
  ] as const)('%j reads "%s"', (allowed, text) => {
    expect(limitText(allowed)).toBe(text);
  });

  it('names queues, and shows an unknown queue as sent', () => {
    expect(queueName('badge_review')).toBe('Badge review');
    expect(queueName('new_queue')).toBe('new_queue');
  });

  it('words each scope kind, with names where the page has them', () => {
    const cities = new Map([['17', 'Lagos']]);
    expect(scopeText({ scope_kind: 'global', scope_value: null })).toBe('Everywhere');
    expect(scopeText({ scope_kind: 'own', scope_value: null })).toBe('Own records');
    expect(scopeText({ scope_kind: 'country', scope_value: 'NG' })).toBe('Country: NG');
    expect(scopeText({ scope_kind: 'city', scope_value: '17' }, { cities })).toBe('City: Lagos');
    expect(scopeText({ scope_kind: 'city', scope_value: '18' }, { cities })).toBe('City: 18');
    expect(
      scopeText(
        { scope_kind: 'country', scope_value: 'GH' },
        { countries: new Map([['GH', 'Ghana']]) },
      ),
    ).toBe('Country: Ghana');
    expect(scopeText({ scope_kind: 'queue', scope_value: 'appeal' })).toBe('Queue: Appeals');
  });
});

describe('the matrix', () => {
  it('lists the live roles holding each permission, system first', () => {
    const matrix: RoleMatrix = {
      permissions: ['users.ban', 'users.read'],
      roles: [
        {
          id: 'c',
          key: 'lagos',
          name: 'Lagos',
          is_system: false,
          archived_at: null,
          permissions: ['users.ban'],
        },
        {
          id: 'r',
          key: 'ghana',
          name: 'Ghana',
          is_system: false,
          archived_at: '2026-11-02T00:00:00.000Z',
          permissions: ['users.ban'],
        },
        {
          id: 's',
          key: 'super_admin',
          name: 'Super admin',
          is_system: true,
          archived_at: null,
          permissions: ['users.ban', 'users.read'],
        },
      ],
    };
    const holders = rolesByPermission(matrix);
    expect(holders.get('users.ban')?.map((item) => item.name)).toEqual(['Super admin', 'Lagos']);
    expect(holders.get('users.read')?.map((item) => item.name)).toEqual(['Super admin']);
    expect(holders.get('users.merge')).toBeUndefined();
  });
});

describe('requests', () => {
  it('works out what a permissions request adds and removes', () => {
    expect(
      permissionChange(
        approval({
          payload: {
            before: { permissions: ['cases.read', 'reports.read'] },
            after: { permissions: ['safety.escalations', 'cases.read', 'cases.assign'] },
          },
        }),
      ),
    ).toEqual({ added: ['cases.assign', 'safety.escalations'], removed: ['reports.read'] });
    expect(
      permissionChange(approval({ payload: { before: {}, after: { permissions: 'x' } } })),
    ).toEqual({ added: [], removed: [] });
  });

  it("picks a role's waiting requests and a rejection that is still the latest decision", () => {
    const waiting = approval({ id: 'w' });
    const elsewhere = approval({ id: 'x', target_id: 'role-2' });
    const grant = approval({ id: 'g', target_type: 'admin_user' });
    const rejected = approval({
      id: 'r',
      status: 'rejected',
      decided_at: '2026-11-15T09:00:00.000Z',
      decision_note: 'Not for nights',
    });
    const approvedBefore = approval({
      id: 'a',
      status: 'executed',
      decided_at: '2026-11-10T09:00:00.000Z',
    });
    const cancelled = approval({
      id: 'c',
      status: 'cancelled',
      decided_at: '2026-11-16T09:00:00.000Z',
    });
    const result = roleRequests(
      [waiting, elsewhere, grant, rejected, approvedBefore, cancelled],
      'role-1',
    );
    expect(result.pending.map((item) => item.id)).toEqual(['w']);
    expect(result.rejected?.id).toBe('r');

    const approvedAfter = approval({
      id: 'b',
      status: 'approved',
      decided_at: '2026-11-16T10:00:00.000Z',
    });
    expect(roleRequests([rejected, approvedAfter], 'role-1').rejected).toBeUndefined();
    expect(roleRequests([], 'role-1')).toEqual({ pending: [], rejected: undefined });
  });

  it('counts whole hours left, never below zero', () => {
    const now = Date.parse('2026-11-14T09:00:00.000Z');
    expect(hoursLeft('2026-11-17T08:59:00.000Z', now)).toBe(71);
    expect(hoursLeft('2026-11-13T09:00:00.000Z', now)).toBe(0);
  });
});

describe('names and ids', () => {
  it('names an admin, or shows the end of the id when the name is not readable', () => {
    const names = new Map([['00000000-0000-4000-8000-000000000001', 'Kemi Adebayo']]);
    expect(adminName('00000000-0000-4000-8000-000000000001', names)).toBe('Kemi Adebayo');
    expect(adminName('00000000-0000-4000-8000-0000000000a1')).toBe('Admin …00a1');
  });

  it('shortens a request id to its last four characters', () => {
    expect(shortId('00000000-0000-4000-8000-00000000a5c9')).toBe('…a5c9');
  });
});
