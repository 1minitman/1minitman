import { describe, expect, it } from 'vitest';
import { formatDay } from '../auth/format';
import {
  historyLine,
  historyWhat,
  historyWho,
  namesCity,
  type RoleHistoryEntry,
} from './role-history';

const ROLE = '00000000-0000-4000-8000-0000000005a3';
const GRANTEE = '00000000-0000-4000-8000-0000000000a2';
const ENDS = '2026-12-31T00:00:00.000Z';

const entry = (over: Partial<RoleHistoryEntry> = {}): RoleHistoryEntry => ({
  id: '41',
  created_at: '2026-11-14T09:00:00.000Z',
  actor_kind: 'admin',
  admin_id: '00000000-0000-4000-8000-000000000001',
  admin_display_name: 'Kemi Admin',
  action: 'role.create',
  target_type: 'admin_role',
  target_id: ROLE,
  grantee_id: null,
  grantee_display_name: null,
  reason: null,
  approval_id: null,
  requester_display_name: null,
  approver_display_name: null,
  source_role_name: null,
  before: null,
  after: null,
  ...over,
});
const grantRow = (over: Partial<RoleHistoryEntry>) =>
  entry({
    target_type: 'admin_user_role',
    target_id: '00000000-0000-4000-8000-0000000006a4',
    grantee_id: GRANTEE,
    grantee_display_name: 'Tobi Admin',
    ...over,
  });

describe('historyWhat: the role', () => {
  it('a new role and a copy', () => {
    expect(historyWhat(entry())).toEqual({ key: 'admin.role.history_created' });
    expect(historyWhat(entry({ action: 'role.clone', after: { source_role_id: ROLE } }))).toEqual({
      key: 'admin.role.history_cloned',
    });
  });

  it('a copy names its source while the source exists (TRX-195)', () => {
    const copy = entry({
      action: 'role.clone',
      after: { source_role_id: ROLE },
      source_role_name: 'Reviewer',
    });
    expect(historyWhat(copy)).toEqual({
      key: 'admin.role.history_cloned_from',
      values: { source: 'Reviewer' },
    });
    expect(historyLine(copy).what).toBe('Role created as a copy of Reviewer');
    expect(historyLine(entry({ action: 'role.clone' })).what).toBe(
      'Role created as a copy of another role',
    );
    // Only a clone row reads the source.
    expect(historyWhat(entry({ source_role_name: 'Reviewer' }))).toEqual({
      key: 'admin.role.history_created',
    });
  });

  it('an edit names the fields it changed, in words', () => {
    expect(
      historyWhat(entry({ action: 'role.update', after: { name: 'N', max_holders: 3 } })),
    ).toEqual({
      key: 'admin.role.history_edited_fields',
      values: { fields: 'Name, Most holders' },
    });
    expect(historyWhat(entry({ action: 'role.update', after: null }))).toEqual({
      key: 'admin.role.history_edited',
    });
  });

  it('a permission change counts what was added and removed', () => {
    expect(
      historyWhat(
        entry({
          action: 'role.permissions.set',
          after: { permissions: ['a', 'b'], added: ['b'], removed: ['c', 'd'] },
        }),
      ),
    ).toEqual({ key: 'admin.role.history_permissions', values: { added: '1', removed: '2' } });
    expect(historyWhat(entry({ action: 'role.permissions.set', after: {} }))).toEqual({
      key: 'admin.role.history_permissions',
      values: { added: '0', removed: '0' },
    });
  });

  it('retire and restore', () => {
    expect(historyWhat(entry({ action: 'role.retire' })).key).toBe('admin.role.history_retired');
    expect(historyWhat(entry({ action: 'role.restore' })).key).toBe('admin.role.history_restored');
  });
});

describe('historyWhat: grants', () => {
  it('a grant everywhere, and one with a scope and an end', () => {
    expect(
      historyWhat(
        grantRow({
          action: 'grant.create',
          target_type: 'admin_user',
          target_id: GRANTEE,
          after: { role_id: ROLE, scope_kind: 'global', scope_value: null, expires_at: null },
        }),
      ),
    ).toEqual({
      key: 'admin.role.history_granted',
      values: { name: 'Tobi Admin', scope: 'Everywhere' },
    });
    expect(
      historyWhat(
        grantRow({
          action: 'grant.create',
          after: { scope_kind: 'city', scope_value: '17', expires_at: ENDS },
        }),
        { cities: new Map([['17', 'Lagos']]) },
      ),
    ).toEqual({
      key: 'admin.role.history_granted_until',
      values: { name: 'Tobi Admin', scope: 'City: Lagos', ends: formatDay(ENDS) },
    });
  });

  it('a grant without a known scope reads as everywhere', () => {
    expect(historyWhat(grantRow({ action: 'grant.create', after: { scope_kind: 'odd' } }))).toEqual(
      { key: 'admin.role.history_granted', values: { name: 'Tobi Admin', scope: 'Everywhere' } },
    );
    expect(
      historyWhat(
        grantRow({
          action: 'grant.create',
          after: { scope_kind: 'queue', scope_value: 'badge_review' },
        }),
      ).values?.scope,
    ).toBe('Queue: Badge review');
  });

  it('a removed grant ended; an extended one says its new end', () => {
    expect(historyWhat(grantRow({ action: 'grant.revoke' }))).toEqual({
      key: 'admin.role.history_ended',
      values: { name: 'Tobi Admin' },
    });
    expect(historyWhat(grantRow({ action: 'grant.extend', after: { expires_at: ENDS } }))).toEqual({
      key: 'admin.role.history_extended',
      values: { name: 'Tobi Admin', ends: formatDay(ENDS) },
    });
    expect(historyWhat(grantRow({ action: 'grant.extend', after: null }))).toEqual({
      key: 'admin.role.history_extended_plain',
      values: { name: 'Tobi Admin' },
    });
  });

  it('a grant that reached its time limit ended too, by the system (TRX-198)', () => {
    const expired = grantRow({
      action: 'grant.expire',
      actor_kind: 'system',
      admin_id: null,
      admin_display_name: null,
      after: { expires_at: ENDS, ended: 'time_limit' },
    });
    expect(historyWhat(expired)).toEqual({
      key: 'admin.role.history_ended',
      values: { name: 'Tobi Admin' },
    });
    expect(historyLine(expired)).toEqual({
      what: 'Grant to Tobi Admin ended',
      who: 'System · time limit reached',
    });
    // Any other system row keeps the plain "System".
    expect(historyWho({ ...expired, action: 'grant.revoke' })).toBe('System');
  });

  it('names the grantee by the end of the id, or "An admin", when the row has no name', () => {
    expect(
      historyWhat(grantRow({ action: 'grant.revoke', grantee_display_name: null })).values,
    ).toEqual({ name: 'Admin …00a2' });
    expect(
      historyWhat(
        grantRow({ action: 'grant.revoke', grantee_display_name: null }),
        {},
        new Map([[GRANTEE, 'Tobi A.']]),
      ).values,
    ).toEqual({ name: 'Tobi A.' });
    expect(
      historyWhat(
        grantRow({ action: 'grant.revoke', grantee_id: null, grantee_display_name: null }),
      ).values,
    ).toEqual({ name: 'An admin' });
  });
});

describe('historyWhat: requests and the rest', () => {
  it('a request sent for approval names the action, and the grantee on a grant', () => {
    expect(historyWhat(entry({ action: 'role.update.request' }))).toEqual({
      key: 'admin.role.history_requested',
      values: { action: 'Edit a role' },
    });
    expect(historyWhat(grantRow({ action: 'grant.revoke.request' }))).toEqual({
      key: 'admin.role.history_requested_for',
      values: { action: 'Remove a role from an admin', name: 'Tobi Admin' },
    });
  });

  it('an action without words shows its label, or its own name', () => {
    expect(historyWhat(entry({ action: 'grant.create.request.x' }))).toEqual({
      key: 'admin.role.history_other',
      values: { action: 'grant.create.request.x' },
    });
    expect(historyWhat(entry({ action: 'admin.update' })).values).toEqual({
      action: 'Change an admin',
    });
  });
});

describe('historyWho and historyLine', () => {
  it('the admin by name, "An admin" without one, and "System"', () => {
    expect(historyWho(entry())).toBe('Kemi Admin');
    expect(historyWho(entry({ admin_display_name: null }))).toBe('An admin');
    expect(historyWho(entry({ actor_kind: 'system', admin_display_name: null }))).toBe('System');
  });

  it('an approved request reads as board A05b draws it (TRX-195, GAP-MOD01-60)', () => {
    // The executed row: its actor is the approver; the line names who asked.
    expect(
      historyWho(
        entry({
          admin_display_name: 'Kemi Adebayo',
          requester_display_name: 'Femi Ojo',
          approver_display_name: 'Kemi Adebayo',
        }),
      ),
    ).toBe('Femi Ojo · approved by Kemi Adebayo');
    // The request row once approved: its actor is the requester.
    expect(
      historyWho(
        entry({
          admin_display_name: 'Femi Ojo',
          requester_display_name: 'Femi Ojo',
          approver_display_name: 'Kemi Adebayo',
        }),
      ),
    ).toBe('Femi Ojo · approved by Kemi Adebayo');
  });

  it('a request not approved, or a row without one, names the actor', () => {
    expect(
      historyWho(entry({ admin_display_name: 'Femi Ojo', requester_display_name: 'Femi Ojo' })),
    ).toBe('Femi Ojo');
    expect(historyWho(entry({ approver_display_name: null }))).toBe('Kemi Admin');
    // Without a requester's name: the approver is added only when not the name shown.
    expect(
      historyWho(entry({ admin_display_name: null, approver_display_name: 'Kemi Adebayo' })),
    ).toBe('An admin · approved by Kemi Adebayo');
    expect(
      historyWho(
        entry({ admin_display_name: 'Kemi Adebayo', approver_display_name: 'Kemi Adebayo' }),
      ),
    ).toBe('Kemi Adebayo');
  });

  it('fills the whole line', () => {
    expect(
      historyLine(grantRow({ action: 'grant.create', after: { scope_kind: 'global' } })),
    ).toEqual({ what: 'Granted to Tobi Admin (Everywhere)', who: 'Kemi Admin' });
    expect(historyLine(grantRow({ action: 'grant.revoke', actor_kind: 'system' })).who).toBe(
      'System',
    );
  });
});

describe('namesCity', () => {
  it('is true only when a row gives a city scope', () => {
    expect(namesCity([entry(), grantRow({ after: { scope_kind: 'city' } })])).toBe(true);
    expect(namesCity([entry(), grantRow({ after: { scope_kind: 'country' } })])).toBe(false);
    expect(namesCity([])).toBe(false);
  });
});
