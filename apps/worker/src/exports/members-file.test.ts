import { describe, expect, test } from 'bun:test';
import { planOf } from '../jobs/exports-admin-build';
import {
  MEMBERS_EXPORT_COLUMNS,
  memberIdsOf,
  membersCsv,
  membersExportKey,
  type MemberExportRow,
} from './members-file';

const ID = '0190a000-0000-7000-8000-000000000396';
const row = (values: Partial<MemberExportRow> = {}): MemberExportRow => ({
  id: ID,
  nickname: 'Chioma',
  age: 31,
  role: 'ACTIVE',
  plan: 'gold',
  status: 'active',
  verified: true,
  country: 'NG',
  city: 'Lagos',
  signed_up_at: '2026-01-02T03:04:05Z',
  last_active_at: null,
  onboarding_step: 10,
  restrictions: [],
  open_reports: false,
  erased_at: null,
  ...values,
});

describe('memberIdsOf (TRX-211)', () => {
  test('1 to 50 distinct uuids are taken; anything else refused', () => {
    expect(memberIdsOf({ member_ids: [ID] })).toEqual([ID]);
    const fifty = Array.from(
      { length: 50 },
      (_, i) => `0190a000-0000-7000-8000-${String(i).padStart(12, '0')}`,
    );
    expect(memberIdsOf({ member_ids: fifty })).toHaveLength(50);
    for (const filters of [
      {},
      { member_ids: [] },
      { member_ids: [...fifty, ID] },
      { member_ids: [ID, ID] },
      { member_ids: ['not-a-uuid'] },
      { member_ids: [42] },
      { member_ids: 'x' },
    ]) {
      expect(memberIdsOf(filters as Record<string, unknown>)).toBeNull();
    }
  });
});

describe('membersCsv (GAP-MOD05-08)', () => {
  test('the directory columns only: no e-mail, phone, name or birth date column', () => {
    const header = membersCsv([]).text.split('\r\n')[0]!.split(',');
    expect(header).toEqual([...MEMBERS_EXPORT_COLUMNS]);
    for (const forbidden of ['email', 'phone', 'first_name', 'last_name', 'birth_date', 'ip']) {
      expect(header).not.toContain(forbidden);
    }
  });

  test('one line per member; the id as its last 8; typed text is formula-guarded and quoted', () => {
    const { text, rowCount } = membersCsv([
      row(),
      row({
        nickname: '=HYPERLINK("x")',
        city: 'Port Harcourt, Rivers',
        restrictions: ['restricted', 'suspended'],
        open_reports: true,
        verified: false,
        age: null,
        last_active_at: '2026-12-01T00:00:00Z',
      }),
    ]);
    expect(rowCount).toBe(2);
    const lines = text.split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe(
      '00000396,Chioma,31,ACTIVE,gold,active,yes,NG,Lagos,2026-01-02T03:04:05Z,,10,,no,',
    );
    expect(lines[2]).toContain(`"'=HYPERLINK(""x"")"`);
    expect(lines[2]).toContain('"Port Harcourt, Rivers"');
    expect(lines[2]).toContain('restricted suspended,yes');
    expect(lines[2]).toContain(',,ACTIVE,gold,active,no,');
  });

  test('one key per export', () => {
    expect(membersExportKey('abc')).toBe('members/abc.csv');
  });
});

describe('planOf: the member plan (MOD-05-API-02)', () => {
  const claim = (values: Record<string, unknown>) =>
    ({
      id: 'e1',
      module: 'A09',
      kind: 'members',
      format: 'csv',
      filters: { member_ids: [ID] },
      ...values,
    }) as never;

  test('an A09 members claim plans the members file with its ids', () => {
    expect(planOf(claim({}))).toEqual({ kind: 'members', ids: [ID] });
  });

  test('another format, or ids that are not 1–50 uuids, are refused', () => {
    expect(() => planOf(claim({ format: 'jsonl' }))).toThrow('format');
    expect(() => planOf(claim({ filters: { member_ids: [] } }))).toThrow('filters');
  });
});
