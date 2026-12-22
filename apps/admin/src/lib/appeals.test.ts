import { describe, expect, it } from 'vitest';
import {
  appealAccess,
  appealQuery,
  appealSearch,
  decideBody,
  isOpen,
  noteOk,
  reasonOk,
} from './appeals';

describe('A16 appeals (P-0793)', () => {
  it('the URL keeps only what the API accepts; the default sort is left out', () => {
    expect(
      appealSearch({
        status: 'in_review',
        sanction_kind: 'warning',
        country: 'ng',
        reason_code: 'harassment',
        sort: 'sla_due_at:asc',
        junk: 'x',
      }),
    ).toEqual({ status: 'in_review', sanction_kind: 'warning', reason_code: 'harassment' });
    expect(appealSearch({ status: 'closed', country: 'NG', sort: 'created_at:desc' })).toEqual({
      country: 'NG',
      sort: 'created_at:desc',
    });
    expect(appealQuery({ status: 'submitted' }, 'c2')).toEqual({
      status: 'submitted',
      cursor: 'c2',
    });
  });

  it('the member message is fixed by the decision (GAP-MOD09-92)', () => {
    expect(decideBody('uphold', '  Stands. ', ' Checked the chat ')).toEqual({
      decision: 'uphold',
      member_message_key: 'appeal.upheld',
      decision_note: 'Stands.',
      reason: 'Checked the chat',
    });
    expect(decideBody('overturn', 'Wrong member', 'Mistaken identity')).toMatchObject({
      member_message_key: 'appeal.overturned',
    });
  });

  it('who may act: rule 24 first, then claim or decide; decided and withdrawn are closed', () => {
    expect(appealAccess({ status: 'submitted', can_decide: true })).toBe('claim');
    expect(appealAccess({ status: 'in_review', can_decide: true })).toBe('decide');
    expect(appealAccess({ status: 'submitted', can_decide: false })).toBe('original_decider');
    expect(appealAccess({ status: 'in_review', can_decide: false })).toBe('original_decider');
    expect(appealAccess({ status: 'upheld', can_decide: false })).toBe('decided');
    expect(appealAccess({ status: 'withdrawn', can_decide: true })).toBe('decided');
    expect(isOpen({ status: 'overturned' })).toBe(false);
  });

  it('the note and the reason', () => {
    expect(noteOk(' ')).toBe(false);
    expect(noteOk('x')).toBe(true);
    expect(noteOk('x'.repeat(2001))).toBe(false);
    expect(reasonOk('four')).toBe(false);
    expect(reasonOk('five!')).toBe(true);
  });
});
