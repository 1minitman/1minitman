import { describe, expect, it } from 'vitest';
import {
  KEY_PATTERN,
  adminName,
  builderRequests,
  collectPages,
  dayOf,
  draftErrors,
  endOfDay,
  extendsGrant,
  grantActions,
  grantBlock,
  grantBody,
  grantErrors,
  grantScopes,
  heldRoleKeys,
  neededBy,
  parseMaxHolders,
  requestKey,
  unsentRequests,
  setChange,
  suggestKey,
  togglePermission,
  withDependencies,
  type Grant,
  type GrantDraft,
  type RoleDraft,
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
  type BuilderRequest,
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

  it('counts hours left to the nearest hour, never below zero', () => {
    const now = Date.parse('2026-11-14T09:00:00.000Z');
    expect(hoursLeft('2026-11-17T08:59:00.000Z', now)).toBe(72);
    expect(hoursLeft('2026-11-17T08:00:00.000Z', now)).toBe(71);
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

const catalogue = [
  { key: 'users.read', depends_on: [] },
  { key: 'users.ban', depends_on: ['users.read'] },
  { key: 'cases.read', depends_on: [] },
  { key: 'cases.assign', depends_on: ['cases.read'] },
  { key: 'chain.c', depends_on: ['cases.assign'] },
];

describe('the permission checklist', () => {
  it('adds every dependency, and theirs', () => {
    expect([...withDependencies(['chain.c'], catalogue)].sort()).toEqual([
      'cases.assign',
      'cases.read',
      'chain.c',
    ]);
  });

  it('ticks with dependencies and keeps a needed one ticked', () => {
    const one = togglePermission(new Set(), 'users.ban', catalogue);
    expect([...one].sort()).toEqual(['users.ban', 'users.read']);
    expect(neededBy('users.read', one, catalogue)).toEqual(['users.ban']);
    expect(togglePermission(one, 'users.read', catalogue)).toBe(one);
    expect([...togglePermission(one, 'users.ban', catalogue)]).toEqual(['users.read']);
  });

  it('lists what two sets add and remove', () => {
    expect(setChange(['a', 'b'], ['c', 'b'])).toEqual({ added: ['c'], removed: ['a'] });
  });
});

describe('the role builder', () => {
  it('suggests a key from the name', () => {
    expect(suggestKey('  Abuja night-shift Reviewer 2 ')).toBe('abuja_night_shift_reviewer');
    expect(suggestKey('Équipe')).toBe('equipe');
    expect(suggestKey('x'.repeat(39) + ' y')).toBe('x'.repeat(39));
    expect(KEY_PATTERN.test('ab')).toBe(false);
    expect(KEY_PATTERN.test('abuja_night')).toBe(true);
  });

  it('reads the holder limit', () => {
    expect(parseMaxHolders(' ')).toBeNull();
    expect(parseMaxHolders('5')).toBe(5);
    expect(parseMaxHolders('0')).toBeUndefined();
    expect(parseMaxHolders('32768')).toBeUndefined();
    expect(parseMaxHolders('2.5')).toBeUndefined();
  });

  const draft = (change: Partial<RoleDraft> = {}): RoleDraft => ({
    name: 'Abuja night reviewer',
    key: 'abuja_night_reviewer',
    description: 'Reviewer plus safety escalations at night.',
    maxHolders: '',
    permissions: new Set(['cases.read']),
    reason: 'Night shift cover',
    ...change,
  });

  it('lists what to fix, in the order of the form', () => {
    expect(draftErrors(draft(), { checkKey: true })).toEqual([]);
    const bad = draft({
      name: 'A',
      key: 'Bad Key',
      description: 'Night',
      maxHolders: 'many',
      permissions: new Set(),
      reason: 'x',
    });
    expect(draftErrors(bad, { checkKey: true }).map((error) => error.field)).toEqual([
      'name',
      'key',
      'description',
      'max_holders',
      'permissions',
      'reason',
    ]);
    expect(draftErrors(bad, { checkKey: false }).map((error) => error.field)).not.toContain('key');
  });

  it('sends a new role, a clone, or a clone with changed permissions as a new role', () => {
    expect(builderRequests({ kind: 'new' }, draft({ maxHolders: '5' }))).toEqual([
      {
        op: 'create',
        body: {
          key: 'abuja_night_reviewer',
          name: 'Abuja night reviewer',
          description: 'Reviewer plus safety escalations at night.',
          max_holders: 5,
          permissions: ['cases.read'],
          reason: 'Night shift cover',
        },
      },
    ]);
    const clone = { kind: 'clone' as const, sourceId: 'src', permissions: ['cases.read'] };
    expect(builderRequests(clone, draft())).toEqual([
      {
        op: 'clone',
        sourceId: 'src',
        body: {
          key: 'abuja_night_reviewer',
          name: 'Abuja night reviewer',
          description: 'Reviewer plus safety escalations at night.',
          reason: 'Night shift cover',
        },
      },
    ]);
    expect(
      builderRequests(clone, draft({ permissions: new Set(['cases.read', 'cases.assign']) }))[0]
        ?.op,
    ).toBe('create');
  });

  it('sends only what an edit changed', () => {
    const edit = {
      kind: 'edit' as const,
      roleId: 'r',
      name: 'Abuja night reviewer',
      description: 'Reviewer plus safety escalations at night.',
      maxHolders: 5,
      permissions: ['cases.read'],
    };
    expect(builderRequests(edit, draft({ maxHolders: '5' }))).toEqual([]);
    expect(builderRequests(edit, draft())).toEqual([
      { op: 'update', roleId: 'r', body: { max_holders: null, reason: 'Night shift cover' } },
    ]);
    expect(
      builderRequests(
        edit,
        draft({ name: 'Abuja nights', maxHolders: '5', permissions: new Set(['users.read']) }),
      ),
    ).toEqual([
      { op: 'update', roleId: 'r', body: { name: 'Abuja nights', reason: 'Night shift cover' } },
      {
        op: 'permissions',
        roleId: 'r',
        body: { permissions: ['users.read'], reason: 'Night shift cover' },
      },
    ]);
    expect(
      builderRequests(edit, draft({ description: 'Changed description here.', maxHolders: '5' })),
    ).toEqual([
      {
        op: 'update',
        roleId: 'r',
        body: { description: 'Changed description here.', reason: 'Night shift cover' },
      },
    ]);
  });

  it('knows the roles the admin holds', () => {
    expect([...heldRoleKeys([{ key: 'super_admin' }])]).toEqual(['super_admin']);
    expect(heldRoleKeys(undefined).size).toBe(0);
  });
});

describe('grants', () => {
  it("offers the scopes the role's permissions allow", () => {
    expect(grantScopes([{ allowed_scopes: ['global'] }])).toEqual(['global']);
    expect(
      grantScopes([
        { allowed_scopes: ['global', 'country'] },
        { allowed_scopes: ['queue', 'own'] },
      ]),
    ).toEqual(['global', 'country', 'queue']);
  });

  it('ends a grant at the end of the chosen day', () => {
    expect(endOfDay('2026-12-31')).toBe('2026-12-31T23:59:59.000Z');
    expect(dayOf('2026-12-31T23:59:59.000Z')).toBe('2026-12-31');
    expect(extendsGrant('2027-01-01', '2026-12-31T23:59:59.000Z')).toBe(true);
    expect(extendsGrant('2026-12-31', '2026-12-31T23:59:59.000Z')).toBe(false);
    expect(extendsGrant('', '2026-12-31T23:59:59.000Z')).toBe(false);
    expect(extendsGrant('2027-01-01', null)).toBe(false);
  });

  const now = Date.parse('2026-12-10T12:00:00.000Z');
  const grantDraft = (change: Partial<GrantDraft> = {}): GrantDraft => ({
    adminId: 'a',
    roleId: 'r',
    scope: 'global',
    scopeValue: '',
    ends: '',
    reason: 'Cover the badge queue',
    ...change,
  });

  it('lists what to fix in a grant', () => {
    expect(grantErrors(grantDraft(), { now })).toEqual([]);
    expect(
      grantErrors(
        grantDraft({
          adminId: '',
          roleId: '',
          scope: 'country',
          scopeValue: 'ng',
          ends: '2026-12-09',
          reason: '',
        }),
        { now },
      ).map((error) => error.message),
    ).toEqual([
      'admin.grant.error_admin',
      'admin.grant.error_role',
      'admin.grant.error_country',
      'admin.grant.error_ends',
      'admin.builder.error_reason',
    ]);
    expect(grantErrors(grantDraft({ scope: 'queue' }), { now })[0]?.message).toBe(
      'admin.grant.error_queue',
    );
    expect(grantErrors(grantDraft({ scope: 'country', scopeValue: 'NG' }), { now })).toEqual([]);
    expect(grantErrors(grantDraft(), { now, endRequired: true })[0]?.message).toBe(
      'admin.grant.error_ends_required',
    );
    expect(grantErrors(grantDraft({ ends: '2026-12-10' }), { now })).toEqual([]);
    expect(grantErrors(grantDraft()).length).toBe(0);
  });

  it('builds the grant body, with a value and an end only when set', () => {
    expect(grantBody(grantDraft())).toEqual({
      admin_id: 'a',
      role_id: 'r',
      scope_kind: 'global',
      reason: 'Cover the badge queue',
    });
    expect(
      grantBody(grantDraft({ scope: 'city', scopeValue: ' 17 ', ends: '2026-12-31' })),
    ).toEqual({
      admin_id: 'a',
      role_id: 'r',
      scope_kind: 'city',
      scope_value: '17',
      expires_at: '2026-12-31T23:59:59.000Z',
      reason: 'Cover the badge queue',
    });
  });

  it('blocks a grant to yourself, or to a full role you do not hold', () => {
    const full = { holders: 2, max_holders: 2 };
    expect(grantBlock({ meId: 'me', adminId: 'me', role: undefined, holderIds: [] })).toBe('self');
    expect(grantBlock({ meId: 'me', adminId: 'x', role: full, holderIds: ['a', 'b'] })).toBe(
      'full',
    );
    expect(
      grantBlock({ meId: 'me', adminId: 'a', role: full, holderIds: ['a', 'b'] }),
    ).toBeUndefined();
    expect(
      grantBlock({
        meId: 'me',
        adminId: 'x',
        role: { holders: 2, max_holders: null },
        holderIds: [],
      }),
    ).toBeUndefined();
    expect(
      grantBlock({ meId: undefined, adminId: '', role: undefined, holderIds: [] }),
    ).toBeUndefined();
  });

  it('offers extend only on a live grant with an end, and nothing on your own or a removed one', () => {
    const grant = (change: Partial<Grant> = {}) =>
      ({
        admin_id: 'a',
        status: 'live',
        expires_at: '2026-12-31T00:00:00.000Z',
        is_break_glass: false,
        ...change,
      }) as Grant;
    expect(grantActions(grant(), 'me')).toEqual(['extend', 'revoke']);
    expect(grantActions(grant({ expires_at: null }), 'me')).toEqual(['revoke']);
    expect(grantActions(grant({ is_break_glass: true }), 'me')).toEqual(['revoke']);
    expect(grantActions(grant({ status: 'expired' }), 'me')).toEqual(['revoke']);
    expect(grantActions(grant({ status: 'revoked' }), 'me')).toEqual([]);
    expect(grantActions(grant({ admin_id: 'me' }), 'me')).toEqual([]);
  });
});

describe('paged lists', () => {
  it('reads every page, and stops at the page cap', async () => {
    const pages: Record<
      string,
      { items: number[]; next_cursor: string | null; has_more: boolean }
    > = {
      first: { items: [1, 2], next_cursor: 'b', has_more: true },
      b: { items: [3], next_cursor: null, has_more: false },
    };
    const cursors: (string | undefined)[] = [];
    const fetchPage = (cursor: string | undefined) => {
      cursors.push(cursor);
      return Promise.resolve(pages[cursor ?? 'first'] ?? pages.b!);
    };
    expect(await collectPages(fetchPage)).toEqual([1, 2, 3]);
    expect(cursors).toEqual([undefined, 'b']);
    expect(await collectPages(fetchPage, 1)).toEqual([1, 2]);
  });
});

describe('unsentRequests', () => {
  const update: BuilderRequest = {
    op: 'update',
    roleId: 'r1',
    body: { name: 'Night', reason: 'first try' },
  };
  const permissions: BuilderRequest = {
    op: 'permissions',
    roleId: 'r1',
    body: { permissions: ['a'], reason: 'first try' },
  };

  it('keeps every request when none was sent', () => {
    expect(unsentRequests([update, permissions], new Set())).toEqual([update, permissions]);
  });

  it('drops a request already accepted, whatever reason it is sent with again', () => {
    const sent = new Set([requestKey(update)]);
    const again = { ...update, body: { ...update.body, reason: 'second try' } };
    expect(unsentRequests([again, permissions], sent)).toEqual([permissions]);
  });

  it('sends a changed request again', () => {
    const sent = new Set([requestKey(update)]);
    const changed = { ...update, body: { ...update.body, name: 'Day' } };
    expect(unsentRequests([changed], sent)).toEqual([changed]);
  });
});
