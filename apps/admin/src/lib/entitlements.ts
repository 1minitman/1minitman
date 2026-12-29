import {
  AdminMatrixUpdateSchema,
  READ_ONLY_MATRIX_KEYS,
  type AdminEntitlementMatrixSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';

// Admin spec A21 "Entitlements" (MOD-10-ADM-03, P-1225 under P-1209): the entitlement matrix, keys × the five
// member roles, each cell typed by its key's `value_type` (`bool`, `int`, `int_or_unlimited`;
// `null` is unlimited). A `plans.manage` holder edits cells; the changed ones, compared with the
// matrix as read, go in one request a second holder approves. The daily cap and Spotlight cells
// are read-only, owned by remote config (GAP-MOD10-92): they are never edited or sent. Pure: the
// page and its tests share it.

export type EntitlementMatrix = z.infer<typeof AdminEntitlementMatrixSchema>;
export type MatrixChange = z.infer<typeof AdminMatrixUpdateSchema>['changes'][number];
export type MatrixRole = MatrixChange['role'];
export type MatrixBody = z.infer<typeof AdminMatrixUpdateSchema>;

/** The roles a change may name, in the contract's order (lowest first). */
export const MATRIX_ROLES: readonly MatrixRole[] =
  AdminMatrixUpdateSchema.shape.changes.element.shape.role.options;

/** At most this many cells in one request (the contract's `changes` bound). */
export const MAX_MATRIX_CHANGES = 200;

export const isReadOnlyKey = (key: string) =>
  (READ_ONLY_MATRIX_KEYS as readonly string[]).includes(key);

/** A cell's id: `ROLE/key`, as the API names cells. */
export const cellId = (role: string, key: string) => `${role}/${key}`;

/** A cell being edited: a switch for `bool`; a number, or "Unlimited", for the others. */
export type CellDraft =
  { kind: 'bool'; on: boolean } | { kind: 'number'; text: string; unlimited: boolean };

/** The draft a cell starts from: its value as read. */
export const draftOf = (valueType: string, value: unknown): CellDraft =>
  valueType === 'bool'
    ? { kind: 'bool', on: value === true }
    : {
        kind: 'number',
        text: typeof value === 'number' ? String(value) : '',
        unlimited: valueType === 'int_or_unlimited' && value === null,
      };

const WHOLE = /^\d{1,9}$/;

/**
 * A draft as the value the API takes: a boolean, a whole number from 0, or `null` (unlimited,
 * only for `int_or_unlimited`). Undefined when it is not one (1MM-STD-21: whole numbers only).
 */
export const parseCell = (
  valueType: string,
  draft: CellDraft,
): boolean | number | null | undefined => {
  if (draft.kind === 'bool') return valueType === 'bool' ? draft.on : undefined;
  if (valueType === 'bool') return undefined;
  if (draft.unlimited) return valueType === 'int_or_unlimited' ? null : undefined;
  const text = draft.text.trim();
  return WHOLE.test(text) ? Number(text) : undefined;
};

/** A value as the grid shows it: "Yes"/"No", a number, "Unlimited", or a dash when unset. */
export const cellText = (
  valueType: string,
  value: unknown,
  words: { yes: string; no: string; unlimited: string },
): string => {
  if (valueType === 'bool') return value === true ? words.yes : value === false ? words.no : '—';
  if (value === null) return valueType === 'int_or_unlimited' ? words.unlimited : '—';
  if (typeof value === 'number') return value.toLocaleString('en-US');
  return '—';
};

/**
 * The edited cells compared with the matrix as read: those whose value differs (`changes`, in
 * the grid's order, never a read-only key) and those whose draft is not a value (`invalid`).
 */
export const matrixChanges = (
  matrix: EntitlementMatrix,
  drafts: ReadonlyMap<string, CellDraft>,
): { changes: (MatrixChange & { from: unknown })[]; invalid: string[] } => {
  const changes: (MatrixChange & { from: unknown })[] = [];
  const invalid: string[] = [];
  for (const entitlement of matrix.entitlements) {
    if (isReadOnlyKey(entitlement.key)) continue;
    for (const role of MATRIX_ROLES) {
      const draft = drafts.get(cellId(role, entitlement.key));
      if (!draft) continue;
      const value = parseCell(entitlement.value_type, draft);
      if (value === undefined) {
        invalid.push(cellId(role, entitlement.key));
        continue;
      }
      const from = matrix.values[role]?.[entitlement.key];
      if (JSON.stringify(from ?? null) === JSON.stringify(value) && from !== undefined) continue;
      changes.push({ role, key: entitlement.key, value, from });
    }
  }
  return { changes, invalid };
};

/** The request body: the changed cells only, the reason, the approver when one is named. */
export const matrixBody = (
  changes: readonly MatrixChange[],
  reason: string,
  approverId: string,
): MatrixBody => ({
  changes: changes.map(({ role, key, value }) => ({ role, key, value })),
  reason: reason.trim(),
  ...(approverId ? { approver_id: approverId } : {}),
});
