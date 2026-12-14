import { describe, expect, it } from 'vitest';
import {
  exportBadge,
  exportBody,
  exportErrors,
  exportReasonError,
  exportRefusal,
  isBuilding,
  rowsText,
  sizeText,
  type ExportDraft,
} from './audit-export';
import { ApiError } from './problem';

const draft = (over: Partial<ExportDraft> = {}): ExportDraft => ({
  from: '2026-11-02',
  to: '2026-11-18',
  format: 'csv',
  reason: 'Regulator evidence for 2026',
  ...over,
});
const refused = (status: number, reason: string, errors: { path: string }[] = []) =>
  new ApiError({
    status,
    reason,
    errors: errors.map((error) => ({ ...error, code: undefined })),
  });

describe('exportErrors', () => {
  it('lets a whole valid form through', () => {
    expect(exportErrors(draft())).toEqual({});
  });

  it('needs both days, in order, and at most one year', () => {
    expect(exportErrors(draft({ from: '', to: '' }))).toEqual({
      from: 'admin.audit_export.from_required',
      to: 'admin.audit_export.to_required',
    });
    expect(exportErrors(draft({ to: '2026-11-01' })).to).toBe('admin.audit_export.to_before');
    expect(exportErrors(draft({ from: '2025-11-19', to: '2026-11-18' })).to).toBe(undefined);
    expect(exportErrors(draft({ from: '2025-11-18', to: '2026-11-18' })).to).toBe(
      'admin.audit_export.too_long',
    );
    expect(exportErrors(draft({ from: '', to: '2026-11-18' })).to).toBe(undefined);
  });

  it('needs a reason of 5 to 2,000 characters', () => {
    expect(exportErrors(draft({ reason: '  ' })).reason).toBe('admin.audit_export.reason_required');
    expect(exportErrors(draft({ reason: 'Why' })).reason).toBe(
      'admin.audit_export.reason_too_short',
    );
    expect(exportErrors(draft({ reason: 'x'.repeat(2001) })).reason).toBe(
      'admin.audit_export.reason_too_long',
    );
  });
});

describe('exportReasonError', () => {
  it('lets 5 to 2,000 characters through, counted after trimming', () => {
    expect(exportReasonError('  Audit  ')).toBe(undefined);
    expect(exportReasonError('x'.repeat(2000))).toBe(undefined);
    expect(exportReasonError('')).toBe('admin.audit_export.reason_required');
    expect(exportReasonError('  Why ')).toBe('admin.audit_export.reason_too_short');
    expect(exportReasonError('x'.repeat(2001))).toBe('admin.audit_export.reason_too_long');
  });
});

describe('exportBody', () => {
  it('sends the instants, the filters, the format and the trimmed reason', () => {
    expect(
      exportBody(
        draft({ format: 'jsonl', reason: ' Regulator evidence ' }),
        { from: new Date('2026-11-01T23:00:00Z'), to: new Date('2026-11-18T23:00:00Z') },
        { action: 'member.' },
      ),
    ).toEqual({
      from: '2026-11-01T23:00:00.000Z',
      to: '2026-11-18T23:00:00.000Z',
      filters: { action: 'member.' },
      format: 'jsonl',
      reason: 'Regulator evidence',
    });
  });
});

describe('export states', () => {
  it('says each state in words', () => {
    expect(exportBadge('ready')).toEqual({ label: 'Ready', tone: 'success' });
    expect(exportBadge('failed')).toEqual({ label: 'Failed', tone: 'error' });
    expect(exportBadge('expired')).toEqual({ label: 'Expired', form: 'dashed' });
    expect(exportBadge('queued')).toEqual({ label: 'Waiting to build', tone: 'info' });
    expect(exportBadge('building')).toEqual({ label: 'Building', tone: 'info' });
  });

  it('is building while queued or building', () => {
    expect(isBuilding({ status: 'queued' })).toBe(true);
    expect(isBuilding({ status: 'building' })).toBe(true);
    expect(isBuilding({ status: 'ready' })).toBe(false);
  });

  it('says the size and rows', () => {
    expect(sizeText(null)).toBe(undefined);
    expect(sizeText('5200000')).toBe('5.2 MB');
    expect(sizeText('812000')).toBe('812 KB');
    expect(sizeText('940')).toBe('940 bytes');
    expect(rowsText(null)).toBe(undefined);
    expect(rowsText('30118')).toBe('30,118 rows');
  });
});

describe('exportRefusal', () => {
  it('names the refusals it knows', () => {
    expect(exportRefusal(refused(422, 'validation', [{ path: 'to' }]))).toBe(
      'admin.audit_export.too_long',
    );
    expect(exportRefusal(refused(410, 'expired'))).toBe('admin.audit_export.link_expired');
    expect(exportRefusal(refused(409, 'illegal_state'))).toBe('admin.audit_export.not_ready');
  });

  it('leaves the rest to the general words', () => {
    expect(exportRefusal(refused(422, 'validation', [{ path: 'reason' }]))).toBe(undefined);
    expect(exportRefusal(refused(403, 'permission'))).toBe(undefined);
  });
});
