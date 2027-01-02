import { describe, expect, test } from 'bun:test';
import { createSafetyCatalogue, type RequestApproval } from './application/catalogue';
import type { MacroStore, ReasonStore } from './application/ports';
import {
  isBundledKey,
  permanentProblem,
  REASON_CREATE,
  REASON_ETAG_FIELDS,
  REASON_UPDATE,
  reasonEtag,
  type ReasonRow,
} from './domain/catalogue';

// MOD-09-API-09c (P-0501, TRX-290): the reason ETag, the permanent prefix, copy keys, and the
// service's hand-off to the approval engine.

const row: ReasonRow = {
  code: 'harassment',
  category: 'harass',
  label_key: 'reason.sanction.harassment',
  member_message_key: 'sanction.harassment',
  is_permanent: false,
  is_active: true,
  sort: 3,
  member_warning_key: 'sanction.warning.harassment',
};

describe('GAP-MOD09-73: the reason ETag', () => {
  test('hashes the fields in a fixed order', () => {
    expect(REASON_ETAG_FIELDS).toEqual([
      'code',
      'category',
      'label_key',
      'member_message_key',
      'is_permanent',
      'is_active',
      'sort',
      // P-1483: appended, never reordered.
      'member_warning_key',
    ]);
    // Pinned: a changed order or hash turns every stored tag stale.
    // P-1483 re-pinned: the row gained member_warning_key (was 0a5abfef3a3a7c42f968ff5e0ec62ef4).
    expect(reasonEtag(row)).toBe('6357603a9f4718e1a2f1bc2d27ed37f5');
    expect(reasonEtag({ ...row })).toBe(reasonEtag(row));
  });

  test('changes when any field changes', () => {
    const changed: Partial<ReasonRow>[] = [
      { code: 'harassment_two' },
      { category: 'money' },
      { label_key: 'reason.sanction.minor' },
      { member_message_key: null },
      { is_permanent: true },
      { is_active: false },
      { sort: 4 },
      { member_warning_key: null },
    ];
    const tags = new Set(changed.map((change) => reasonEtag({ ...row, ...change })));
    expect(tags.size).toBe(changed.length);
    expect(tags.has(reasonEtag(row))).toBe(false);
  });
});

describe('reason fields', () => {
  test('a permanent code starts with "permanent"', () => {
    expect(permanentProblem('permanent_minor', true)).toBeNull();
    expect(permanentProblem('minor', false)).toBeNull();
    expect(permanentProblem('minor', true)).toMatchObject({ path: 'code', code: 'not_allowed' });
  });

  test('copy keys of the shipped English catalogue', () => {
    expect(isBundledKey('reason.sanction.harassment')).toBe(true);
    expect(isBundledKey('reason.sanction.not_a_key_anywhere')).toBe(false);
  });
});

describe('the service', () => {
  const unused = (): never => {
    throw new Error('not used');
  };
  const reasons = (etag: string): ReasonStore => ({
    list: () => Promise.resolve([{ ...row, etag, pending_approval_id: null }]),
    etag: () => Promise.resolve(etag),
  });
  const macros = { list: unused, create: unused, update: unused, remove: unused } as MacroStore;
  const asked: Parameters<RequestApproval>[0][] = [];
  const ask: RequestApproval = (input) => {
    asked.push(input);
    return Promise.resolve({ approval_id: 'a' });
  };

  test('a new code is an approval request, the reason kept apart from the change', async () => {
    asked.length = 0;
    const catalogue = createSafetyCatalogue({ reasons: reasons('t1'), macros });
    expect((await catalogue.reasons())[0]?.etag).toBe('t1');
    await catalogue.createReason(
      {
        code: 'spam_links',
        category: 'other',
        label_key: 'reason.sanction.harassment',
        is_permanent: false,
        sort: 20,
        reason: 'a new code',
      },
      ask,
    );
    expect(asked).toEqual([
      {
        action: REASON_CREATE,
        targetId: null,
        change: {
          code: 'spam_links',
          category: 'other',
          label_key: 'reason.sanction.harassment',
          is_permanent: false,
          sort: 20,
        },
        reason: 'a new code',
      },
    ]);
  });

  test('a change names the tag it read: stale is 412 and asks nothing', async () => {
    asked.length = 0;
    const catalogue = createSafetyCatalogue({ reasons: reasons('t1'), macros });
    await expect(
      catalogue.updateReason('harassment', 't0', { sort: 9, reason: 'reorder' }, ask),
    ).rejects.toMatchObject({ code: 'precondition_failed' });
    expect(asked).toEqual([]);
    await catalogue.updateReason('harassment', 't1', { sort: 9, reason: 'reorder' }, ask);
    expect(asked).toEqual([
      { action: REASON_UPDATE, targetId: 'harassment', change: { sort: 9 }, reason: 'reorder' },
    ]);
  });
});
