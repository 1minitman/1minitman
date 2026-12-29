import { AdminMatrixUpdateSchema, READ_ONLY_MATRIX_KEYS } from '@1minitman/contracts';
import { describe, expect, it } from 'vitest';
import {
  MATRIX_ROLES,
  MAX_MATRIX_CHANGES,
  cellId,
  cellText,
  draftOf,
  isReadOnlyKey,
  matrixBody,
  matrixChanges,
  parseCell,
  type CellDraft,
  type EntitlementMatrix,
} from './entitlements';

// P-1225 (TRX-999): the matrix's pure rules: typed values in words, whole numbers only, the changed
// cells against the read, read-only keys never sent, and the contract's 200-cell bound.

const MATRIX: EntitlementMatrix = {
  version: 4,
  pending_approval_id: null,
  entitlements: [
    { key: 'chat.read_receipts', value_type: 'bool', description: 'Read receipts' },
    { key: 'media.photos_max', value_type: 'int', description: 'Photos' },
    { key: 'chat.open_conversations', value_type: 'int_or_unlimited', description: 'Open chats' },
    { key: 'discovery.specs_per_day', value_type: 'int_or_unlimited', description: 'Daily specs' },
  ],
  values: {
    BASIC: {
      'chat.read_receipts': false,
      'media.photos_max': 1,
      'chat.open_conversations': 0,
      'discovery.specs_per_day': 25,
    },
    SUPER: {
      'chat.read_receipts': true,
      'media.photos_max': 20,
      'chat.open_conversations': null,
      'discovery.specs_per_day': null,
    },
  },
};
const WORDS = { yes: 'Yes', no: 'No', unlimited: 'Unlimited' };
const num = (text: string, unlimited = false): CellDraft => ({ kind: 'number', text, unlimited });

describe('A21 entitlement matrix (P-1209)', () => {
  it('names the five roles in the contract order and the read-only keys from contracts', () => {
    expect(MATRIX_ROLES).toEqual(['BASIC', 'PENDING_REVIEW', 'ACTIVE', 'CLASSIC', 'SUPER']);
    for (const key of READ_ONLY_MATRIX_KEYS) expect(isReadOnlyKey(key)).toBe(true);
    expect(isReadOnlyKey('chat.read_receipts')).toBe(false);
    expect(cellId('ACTIVE', 'groups.post')).toBe('ACTIVE/groups.post');
  });

  it('shows each type in words', () => {
    expect(cellText('bool', true, WORDS)).toBe('Yes');
    expect(cellText('bool', false, WORDS)).toBe('No');
    expect(cellText('bool', undefined, WORDS)).toBe('—');
    expect(cellText('int', 1200, WORDS)).toBe('1,200');
    expect(cellText('int_or_unlimited', null, WORDS)).toBe('Unlimited');
    expect(cellText('int', null, WORDS)).toBe('—');
    expect(cellText('int_or_unlimited', 0, WORDS)).toBe('0');
  });

  it('starts a draft from the value read', () => {
    expect(draftOf('bool', true)).toEqual({ kind: 'bool', on: true });
    expect(draftOf('int', 3)).toEqual(num('3'));
    expect(draftOf('int_or_unlimited', null)).toEqual(num('', true));
    expect(draftOf('int_or_unlimited', 20)).toEqual(num('20'));
  });

  it('takes whole numbers from 0, Unlimited only where the type has it', () => {
    expect(parseCell('bool', { kind: 'bool', on: false })).toBe(false);
    expect(parseCell('int', num(' 7 '))).toBe(7);
    expect(parseCell('int', num('0'))).toBe(0);
    for (const bad of ['', '-1', '2.5', '1e3', 'ten', '1 000']) {
      expect(parseCell('int', num(bad))).toBeUndefined();
    }
    expect(parseCell('int_or_unlimited', num('', true))).toBeNull();
    expect(parseCell('int', num('', true))).toBeUndefined();
    expect(parseCell('bool', num('1'))).toBeUndefined();
    expect(parseCell('int', { kind: 'bool', on: true })).toBeUndefined();
  });

  it('collects only changed cells, in grid order, never a read-only key', () => {
    const drafts = new Map<string, CellDraft>([
      [cellId('SUPER', 'media.photos_max'), num('25')],
      [cellId('BASIC', 'chat.read_receipts'), { kind: 'bool', on: true }],
      // Unchanged: back to the value read.
      [cellId('BASIC', 'media.photos_max'), num('1')],
      [cellId('SUPER', 'chat.open_conversations'), num('', true)],
      [cellId('BASIC', 'chat.open_conversations'), num('', true)],
      // A missing cell given a value is a change.
      [cellId('ACTIVE', 'media.photos_max'), num('3')],
      // Read-only: never sent, even when edited.
      [cellId('BASIC', 'discovery.specs_per_day'), num('60')],
    ]);
    const { changes, invalid } = matrixChanges(MATRIX, drafts);
    expect(invalid).toEqual([]);
    expect(changes).toEqual([
      { role: 'BASIC', key: 'chat.read_receipts', value: true, from: false },
      { role: 'ACTIVE', key: 'media.photos_max', value: 3, from: undefined },
      { role: 'SUPER', key: 'media.photos_max', value: 25, from: 20 },
      { role: 'BASIC', key: 'chat.open_conversations', value: null, from: 0 },
    ]);
  });

  it('lists the cells that are not a value, and leaves them out of the changes', () => {
    const drafts = new Map<string, CellDraft>([
      [cellId('BASIC', 'media.photos_max'), num('1.5')],
      [cellId('SUPER', 'media.photos_max'), num('21')],
    ]);
    expect(matrixChanges(MATRIX, drafts)).toEqual({
      changes: [{ role: 'SUPER', key: 'media.photos_max', value: 21, from: 20 }],
      invalid: ['BASIC/media.photos_max'],
    });
  });

  it('sends the changed cells only, the reason trimmed and the approver when named', () => {
    const changes = [{ role: 'SUPER' as const, key: 'media.photos_max', value: 25, from: 20 }];
    expect(matrixBody(changes, '  Owner raised the cap  ', '')).toEqual({
      changes: [{ role: 'SUPER', key: 'media.photos_max', value: 25 }],
      reason: 'Owner raised the cap',
    });
    expect(matrixBody(changes, 'Owner raised the cap', 'a1').approver_id).toBe('a1');
  });

  it('keeps to the contract bound of 200 changes', () => {
    const body = (count: number) => ({
      changes: Array.from({ length: count }, () => ({
        role: 'BASIC',
        key: 'media.photos_max',
        value: 1,
      })),
      reason: 'Owner raised the cap',
    });
    expect(AdminMatrixUpdateSchema.safeParse(body(MAX_MATRIX_CHANGES)).success).toBe(true);
    expect(AdminMatrixUpdateSchema.safeParse(body(MAX_MATRIX_CHANGES + 1)).success).toBe(false);
  });
});
