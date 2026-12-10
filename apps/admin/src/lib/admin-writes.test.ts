import { describe, expect, it } from 'vitest';
import {
  adminActions,
  adminRefusalKey,
  inviteBody,
  inviteErrors,
  namesBody,
  namesErrors,
  type InviteDraft,
} from './admin-writes';

const ME = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const ROLE = '00000000-0000-4000-8000-0000000000aa';
const open = { locked: false } as const;
const locked = { locked: true } as const;
const lockOf = (lock: { locked: boolean }) => ({
  ...lock,
  locked_until: null,
  failed_logins: 0,
  lock_reason: null,
  lock_incident_id: null,
  incident_open: false,
});
const all = { meId: ME, canManage: true, canUnlock: true };

describe('adminActions', () => {
  it('offers nothing on your own account or before /me is read', () => {
    expect(adminActions({ id: ME, status: 'active', lock: lockOf(locked) }, all)).toEqual([]);
    expect(
      adminActions(
        { id: OTHER, status: 'active', lock: lockOf(open) },
        { ...all, meId: undefined },
      ),
    ).toEqual([]);
  });

  it('offers what each status allows, as the API checks it', () => {
    const ops = (status: 'invited' | 'active' | 'suspended' | 'deactivated') =>
      adminActions({ id: OTHER, status, lock: lockOf(open) }, all);
    expect(ops('invited')).toEqual(['update', 'resend', 'deactivate']);
    expect(ops('active')).toEqual(['update', 'suspend', 'deactivate', 'reset_mfa']);
    expect(ops('suspended')).toEqual(['update', 'reactivate', 'deactivate', 'reset_mfa']);
    expect(ops('deactivated')).toEqual([]);
  });

  it('offers unlock only on a lock in force, with admins.unlock', () => {
    const admin = { id: OTHER, status: 'active' as const, lock: lockOf(locked) };
    expect(adminActions(admin, all)).toContain('unlock');
    expect(adminActions(admin, { ...all, canUnlock: false })).not.toContain('unlock');
    expect(adminActions(admin, { ...all, canManage: false })).toEqual(['unlock']);
    expect(adminActions({ ...admin, lock: lockOf(open) }, all)).not.toContain('unlock');
  });
});

const draft: InviteDraft = {
  fullName: 'Ada Example',
  displayName: 'Ada',
  email: 'ada@example.test',
  roleIds: [ROLE],
  reason: 'New support lead',
};

describe('inviteErrors and inviteBody', () => {
  it('accepts a complete invite and sends each role everywhere', () => {
    expect(inviteErrors(draft)).toEqual([]);
    expect(
      inviteBody({ ...draft, fullName: ' Ada Example ', reason: ' New support lead ' }),
    ).toEqual({
      full_name: 'Ada Example',
      display_name: 'Ada',
      email: 'ada@example.test',
      roles: [{ role_id: ROLE, scope_kind: 'global' }],
      reason: 'New support lead',
    });
  });

  it('lists every field to fix, in the order of the form', () => {
    const errors = inviteErrors({
      fullName: 'A',
      displayName: 'x'.repeat(41),
      email: 'not an address',
      roleIds: [],
      reason: 'no',
    });
    expect(errors.map((error) => error.field)).toEqual([
      'full_name',
      'display_name',
      'email',
      'roles',
      'reason',
    ]);
  });

  it('takes the contract bounds: full name to 120, display name to 40', () => {
    expect(inviteErrors({ ...draft, fullName: 'x'.repeat(120) })).toEqual([]);
    expect(inviteErrors({ ...draft, fullName: 'x'.repeat(121) })[0]?.field).toBe('full_name');
    expect(inviteErrors({ ...draft, displayName: 'x'.repeat(40) })).toEqual([]);
  });
});

describe('namesErrors and namesBody', () => {
  const admin = { full_name: 'Ada Example', display_name: 'Ada' };

  it('needs at least one name changed', () => {
    expect(namesErrors({ fullName: 'Ada Example', displayName: 'Ada' }, admin)).toEqual([
      { field: 'names', message: 'admin.admins.error_names_unchanged' },
    ]);
    expect(namesErrors({ fullName: 'Ada Example', displayName: 'Ada E' }, admin)).toEqual([]);
  });

  it('checks each name against the contract', () => {
    const errors = namesErrors({ fullName: '', displayName: 'A' }, admin);
    expect(errors.map((error) => error.field)).toEqual(['full_name', 'display_name']);
  });

  it('sends only the names that changed', () => {
    expect(namesBody({ fullName: 'Ada Example', displayName: ' Ada E ' }, admin, ' Typo ')).toEqual(
      {
        display_name: 'Ada E',
        reason: 'Typo',
      },
    );
    expect(namesBody({ fullName: 'Ada Lovelace', displayName: 'Ada' }, admin, 'Name')).toEqual({
      full_name: 'Ada Lovelace',
      reason: 'Name',
    });
  });
});

describe('adminRefusalKey', () => {
  const problem = (reason: string, extra: { cause?: string; errors?: never[] } = {}) => ({
    reason,
    errors: [],
    ...extra,
  });

  it('names the last super admin, the break-glass account and a changed status', () => {
    expect(
      adminRefusalKey(problem('illegal_state', { cause: 'last_super_admin' }), 'suspend'),
    ).toBe('admin.admins.refused_last_super_admin');
    expect(adminRefusalKey(problem('illegal_state', { cause: 'break_glass' }), 'deactivate')).toBe(
      'admin.admins.refused_break_glass',
    );
    expect(adminRefusalKey(problem('illegal_state'), 'reactivate')).toBe(
      'admin.admins.refused_status_changed',
    );
    expect(adminRefusalKey(problem('illegal_state'), 'unlock')).toBe(
      'admin.admins.refused_not_locked',
    );
  });

  it('names an address in use and one off the staff domains on an invite', () => {
    expect(adminRefusalKey(problem('duplicate'), 'invite')).toBe('admin.admins.refused_email_used');
    expect(
      adminRefusalKey(
        { reason: 'validation', errors: [{ path: 'email', code: 'not_allowed' }] },
        'invite',
      ),
    ).toBe('admin.admins.refused_email_domain');
  });

  it('leaves every other refusal to the shared sentence', () => {
    expect(adminRefusalKey(problem('permission'), 'suspend')).toBeUndefined();
    expect(adminRefusalKey(problem('duplicate'), 'update')).toBeUndefined();
    expect(adminRefusalKey(problem('validation'), 'invite')).toBeUndefined();
    expect(adminRefusalKey(problem('dependency_unavailable'), 'invite')).toBeUndefined();
  });
});
