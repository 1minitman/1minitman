import { describe, expect, it } from 'vitest';
import {
  actorText,
  auditAppended,
  auditQuery,
  auditSearch,
  auditTargetLink,
  auditTime,
  chainBadge,
  cleanFilters,
  isSuperAdmin,
  prettyJson,
  rangeRefusal,
  rangeRunAwaited,
  runResult,
  searchFilters,
  shortHash,
  timeIn,
  verifyBody,
  verifyErrors,
  verifyRefusal,
} from './audit';
import type { ApiProblem } from './problem';

const APPROVAL = '0b7c5a52-7d4e-4c1e-9a3b-2f6d8e1c4a60';
const problem = (over: Partial<ApiProblem>): ApiProblem => ({
  status: 422,
  reason: 'validation',
  errors: [],
  ...over,
});

describe('cleanFilters', () => {
  it('trims, drops empty filters and keeps the picked ones', () => {
    expect(
      cleanFilters({
        action: '  member. ',
        target_id: '',
        q: ' req_1 ',
        actor_kind: 'admin',
        has_reason: 'true',
        admin_id: APPROVAL,
      }),
    ).toEqual({
      filters: {
        action: 'member.',
        q: 'req_1',
        actor_kind: 'admin',
        has_reason: 'true',
        admin_id: APPROVAL,
      },
      errors: {},
    });
  });

  it('stops what the API would refuse', () => {
    const { filters, errors } = cleanFilters({
      action: 'm',
      approval_id: 'apr_123',
      target_type: 'x'.repeat(201),
      permission_key: 'roles.manage',
    });
    expect(filters).toEqual({ permission_key: 'roles.manage' });
    expect(errors).toEqual({
      action: 'admin.audit.action_too_short',
      approval_id: 'admin.audit.approval_id_bad',
      target_type: 'admin.audit.filter_too_long',
    });
  });
});

describe('rangeRefusal', () => {
  it('names the limit the API gives', () => {
    expect(
      rangeRefusal(problem({ limit: 31, errors: [{ path: 'to', code: 'out_of_range' }] })),
    ).toBe('Pick 31 days or fewer to search.');
  });

  it('says a reversed range must end after it starts', () => {
    expect(rangeRefusal(problem({ errors: [{ path: 'to', code: 'out_of_range' }] }))).toBe(
      'The period must end after it starts.',
    );
  });

  it('is not about the range otherwise', () => {
    expect(rangeRefusal(problem({ errors: [{ path: 'action', code: undefined }] }))).toBe(
      undefined,
    );
    expect(rangeRefusal(problem({ status: 403, errors: [{ path: 'to', code: undefined }] }))).toBe(
      undefined,
    );
  });
});

describe('actorText', () => {
  it('names the admin, or says System or Member', () => {
    expect(actorText({ actor_kind: 'admin', admin_display_name: 'Kemi Adebayo' })).toBe(
      'Kemi Adebayo',
    );
    expect(actorText({ actor_kind: 'admin', admin_display_name: null })).toBe('An admin');
    expect(actorText({ actor_kind: 'system', admin_display_name: null })).toBe('System');
    expect(actorText({ actor_kind: 'member', admin_display_name: null })).toBe('Member');
  });
});

describe('times', () => {
  const at = '2026-11-14T15:22:09.000Z';
  it('reads a time in a zone, with seconds', () => {
    expect(timeIn(at, 'Africa/Lagos')).toBe('14 Nov 2026, 16:22:09');
  });

  it('gives the local time and the same instant in UTC', () => {
    expect(auditTime(at, 'Africa/Lagos')).toEqual({
      local: '14 Nov 2026, 16:22:09',
      utc: '14 Nov 2026, 15:22:09 UTC',
    });
  });

  it("uses the admin's own zone when none is given", () => {
    expect(auditTime(at).local).toBe(timeIn(at));
  });
});

describe('shortHash and prettyJson', () => {
  it('shortens a hash to its ends', () => {
    expect(shortHash(`4b1d${'0'.repeat(56)}e92a`)).toBe('sha256:4b1d…e92a');
  });

  it('lays JSON out on lines', () => {
    expect(prettyJson({ a: 1 })).toBe('{\n  "a": 1\n}');
  });
});

describe('auditTargetLink', () => {
  it('links the targets that have a console page', () => {
    expect(auditTargetLink({ target_type: 'admin_role', target_id: 'r1' })).toEqual({
      to: '/access/roles/$roleId',
      params: { roleId: 'r1' },
    });
    expect(auditTargetLink({ target_type: 'admin_approval', target_id: 'a1' })).toEqual({
      to: '/access/approvals/$approvalId',
      params: { approvalId: 'a1' },
    });
    expect(auditTargetLink({ target_type: 'admin_user_role', target_id: 'g1' })).toEqual({
      to: '/access/grants',
    });
    expect(auditTargetLink({ target_type: 'admin_session', target_id: null })).toEqual({
      to: '/access/sessions',
    });
  });

  it('links nothing else', () => {
    expect(auditTargetLink({ target_type: 'admin_role', target_id: null })).toBe(null);
    expect(auditTargetLink({ target_type: 'admin_approval', target_id: null })).toBe(null);
    expect(auditTargetLink({ target_type: 'account_restrictions', target_id: 'x' })).toBe(null);
  });
});

describe('badges', () => {
  it("says the row's place in the chain", () => {
    expect(chainBadge('verified')).toEqual({ label: 'Verified in chain', tone: 'success' });
    expect(chainBadge('broken')).toEqual({ label: 'Chain broken near this row', tone: 'error' });
    expect(chainBadge('unchecked')).toEqual({ label: 'Not checked yet', form: 'dashed' });
  });

  it("says a check's result", () => {
    const done = '2026-11-19T01:30:41Z';
    expect(runResult({ result: 'ok', finished_at: done })).toEqual({
      label: 'Chain OK',
      tone: 'success',
    });
    expect(runResult({ result: 'broken', finished_at: done }).tone).toBe('error');
    expect(runResult({ result: 'failed', finished_at: done }).tone).toBe('warning');
    expect(runResult({ result: null, finished_at: null })).toEqual({
      label: 'Running',
      form: 'dashed',
    });
  });
});

describe('auditQuery', () => {
  const range = { from: new Date('2026-11-18T20:14:00Z'), to: new Date('2026-11-19T20:14:00Z') };
  it('sends the range, the order and the filters', () => {
    expect(auditQuery(range, { action: 'member.' }, false)).toEqual({
      from: '2026-11-18T20:14:00.000Z',
      to: '2026-11-19T20:14:00.000Z',
      sort: 'created_at:desc',
      action: 'member.',
    });
    expect(auditQuery(range, {}, true).sort).toBe('created_at:asc');
  });
});

describe('auditSearch', () => {
  it('keeps the known parameters in their known forms', () => {
    expect(
      auditSearch({
        range: '7d',
        order: 'asc',
        admin_id: APPROVAL,
        actor_kind: 'system',
        has_reason: 'false',
        action: ' member. ',
        q: 'req_1',
        other: 'x',
      }),
    ).toEqual({
      range: '7d',
      order: 'asc',
      admin_id: APPROVAL,
      actor_kind: 'system',
      has_reason: 'false',
      action: 'member.',
      q: 'req_1',
    });
  });

  it('keeps a custom range only with both days', () => {
    expect(auditSearch({ range: 'custom', from: '2026-11-01', to: '2026-11-18' })).toEqual({
      range: 'custom',
      from: '2026-11-01',
      to: '2026-11-18',
    });
    expect(auditSearch({ range: 'custom', from: '2026-11-01' })).toEqual({});
    expect(auditSearch({ range: 'custom', from: 'yesterday', to: '2026-11-18' })).toEqual({});
  });

  it('drops the default and anything unknown', () => {
    expect(
      auditSearch({
        range: '24h',
        order: 'desc',
        admin_id: 'me',
        actor_kind: 'robot',
        has_reason: 'yes',
        target_id: '  ',
        q: 7,
      }),
    ).toEqual({});
    expect(auditSearch({ range: '90d' })).toEqual({});
  });

  it('separates the filters from the range and order', () => {
    expect(
      searchFilters({ range: 'today', from: 'a', to: 'b', order: 'asc', action: 'member.' }),
    ).toEqual({ action: 'member.' });
  });
});

describe('auditAppended', () => {
  it('reads the id, action and time of a new row', () => {
    expect(
      auditAppended(
        JSON.stringify({
          type: 'audit.appended',
          data: { id: '44821', action: 'role.update', created_at: '2026-11-19T20:14:02Z' },
        }),
      ),
    ).toEqual({ id: '44821', action: 'role.update', created_at: '2026-11-19T20:14:02Z' });
  });

  it('is nothing for anything else', () => {
    expect(auditAppended('not json')).toBe(undefined);
    expect(auditAppended('null')).toBe(undefined);
    expect(auditAppended(JSON.stringify({ data: { id: 7, action: 'x', created_at: 'y' } }))).toBe(
      undefined,
    );
  });
});

describe('isSuperAdmin', () => {
  it('holds only with the super_admin role', () => {
    expect(isSuperAdmin({ roles: [{ key: 'reviewer' }, { key: 'super_admin' }] })).toBe(true);
    expect(isSuperAdmin({ roles: [{ key: 'reviewer' }] })).toBe(false);
    expect(isSuperAdmin(undefined)).toBe(false);
  });
});

describe('verifyErrors', () => {
  it('needs both days, the last on or after the first', () => {
    expect(verifyErrors({ from: '', to: '' })).toEqual({
      from: 'admin.audit.verify_day_needed',
      to: 'admin.audit.verify_day_needed',
    });
    expect(verifyErrors({ from: '2026-12-09', to: '2026-12-08' })).toEqual({
      to: 'admin.audit.range_reversed',
    });
    expect(verifyErrors({ from: '2026-12-08', to: '2026-12-08' })).toEqual({});
  });
});

describe('verifyBody', () => {
  const range = {
    from: new Date('2026-12-07T23:00:00.000Z'),
    to: new Date('2026-12-11T23:00:00.000Z'),
  };
  it('sends the whole days as instants', () => {
    expect(verifyBody(range, new Date('2026-12-12T10:00:00.000Z'))).toEqual({
      from: '2026-12-07T23:00:00.000Z',
      to: '2026-12-11T23:00:00.000Z',
    });
  });
  it('ends at now when the last day is today, since the API refuses a future end', () => {
    expect(verifyBody(range, new Date('2026-12-11T09:30:00.000Z')).to).toBe(
      '2026-12-11T09:30:00.000Z',
    );
  });
});

describe('verifyRefusal', () => {
  const onTo = [{ path: 'to', code: 'out_of_range' as const }];
  it("names the API's own limit for too long a period", () => {
    expect(verifyRefusal(problem({ limit: 7, errors: onTo }))).toBe(
      'Pick 7 days or fewer to check.',
    );
  });
  it('asks for days that have started when the API gives no limit', () => {
    expect(verifyRefusal(problem({ errors: onTo }))).toBe('Pick days that have already started.');
  });
  it('says one is waiting, or that it cannot run now', () => {
    expect(verifyRefusal(problem({ status: 409, reason: 'duplicate' }))).toBe(
      "A check is already waiting to start. Its result shows here when it's done.",
    );
    expect(verifyRefusal(problem({ status: 409, reason: 'illegal_state' }))).toBe(
      "The check can't be run on demand right now.",
    );
  });
  it('leaves anything else to the general words', () => {
    expect(verifyRefusal(problem({ status: 403, reason: 'permission' }))).toBeUndefined();
    expect(
      verifyRefusal(problem({ errors: [{ path: 'from', code: 'invalid_format' }] })),
    ).toBeUndefined();
  });
});

describe('rangeRunAwaited', () => {
  const done = { id: 'run-1', finished_at: '2026-12-11T09:00:41.000Z' };
  it('reads again while a range check is running', () => {
    expect(rangeRunAwaited({ id: 'run-1', finished_at: null }, undefined)).toBe(true);
  });
  it('rests when nothing was asked and the last check is done', () => {
    expect(rangeRunAwaited(done, undefined)).toBe(false);
    expect(rangeRunAwaited(null, undefined)).toBe(false);
  });
  it('waits after asking until a new check shows, then until it is done', () => {
    expect(rangeRunAwaited(null, null)).toBe(true);
    expect(rangeRunAwaited(done, 'run-1')).toBe(true);
    expect(rangeRunAwaited({ id: 'run-2', finished_at: null }, 'run-1')).toBe(true);
    expect(rangeRunAwaited({ ...done, id: 'run-2' }, 'run-1')).toBe(false);
  });
});
