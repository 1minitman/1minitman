import type { AdminRemoteConfigSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { t, type MessageKey } from './i18n';
import { LIMITS } from './rbac';

// The A31c remote config (MOD-02-ADM-01b): pure helpers for the key list and the value editor.
// A change is the value only (GAP-MOD02-21), typed by the row's `value_type` and inside its
// `min_value`–`max_value` (rule 4), and always a request a second admin approves, under the row's
// own `permission_key` (rule 6). The board's editor is one "Value (JSON)" box for every type.

/** As the generated client gives it: `value` is `unknown`, so optional in the type. */
export type RemoteKey = Omit<z.infer<typeof AdminRemoteConfigSchema>, 'value'> & {
  value?: unknown;
};
export type ValueType = RemoteKey['value_type'];

/** A value as JSON, as the board writes it: `15`, `true`, `"23:00"`, `{"a":1}`. */
export const valueText = (value: unknown) => JSON.stringify(value) ?? 'null';

/** The value with its unit when it has one ("15 minutes"). */
export const valueWithUnit = (row: Pick<RemoteKey, 'value' | 'unit'>) =>
  row.unit ? `${valueText(row.value)} ${row.unit}` : valueText(row.value);

const TYPE_HINT: Record<ValueType, MessageKey> = {
  int: 'admin.remote.type_int',
  number: 'admin.remote.type_number',
  bool: 'admin.remote.type_bool',
  string: 'admin.remote.type_string',
  json: 'admin.remote.type_json',
};

/** What the box takes: the type, then the range and unit where the row has them. */
export const valueHint = (
  row: Pick<RemoteKey, 'value_type' | 'min_value' | 'max_value' | 'unit'>,
) => {
  const parts = [t(TYPE_HINT[row.value_type])];
  if (row.min_value !== null && row.max_value !== null) {
    parts.push(t('admin.remote.range_both', { min: row.min_value, max: row.max_value }));
  } else if (row.min_value !== null) {
    parts.push(t('admin.remote.range_min', { min: row.min_value }));
  } else if (row.max_value !== null) {
    parts.push(t('admin.remote.range_max', { max: row.max_value }));
  }
  if (row.unit) parts.push(t('admin.remote.unit', { unit: row.unit }));
  return parts.join(' ');
};

export type ValueCheck = { ok: true; value: unknown } | { ok: false; message: MessageKey };

/**
 * The typed text as the row's type takes it, or why not. The same checks as the API's
 * (`remoteValueProblem`), so a refusal is caught before a request is made.
 */
export const parseValue = (
  text: string,
  row: Pick<RemoteKey, 'value_type' | 'min_value' | 'max_value'>,
): ValueCheck => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, message: 'admin.remote.error_json' };
  }
  // JSON null is "not set" (rule 2): the key goes back to the apps' own default.
  if (value === null) return { ok: true, value };
  switch (row.value_type) {
    case 'int':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return { ok: false, message: 'admin.remote.error_int' };
      }
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return { ok: false, message: 'admin.remote.error_number' };
      }
      break;
    case 'bool':
      if (typeof value !== 'boolean') return { ok: false, message: 'admin.remote.error_bool' };
      break;
    case 'string':
      if (typeof value !== 'string') return { ok: false, message: 'admin.remote.error_string' };
      break;
    case 'json':
      if (typeof value !== 'object') return { ok: false, message: 'admin.remote.error_object' };
      break;
  }
  if (typeof value === 'number') {
    if (
      (row.min_value !== null && value < row.min_value) ||
      (row.max_value !== null && value > row.max_value)
    ) {
      return { ok: false, message: 'admin.remote.error_range' };
    }
  }
  return { ok: true, value };
};

/** Same value, whatever the spacing or key order the text was typed with. */
export const sameValue = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => sameValue(item, b[index]))
    );
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const left = Object.keys(a);
    return (
      left.length === Object.keys(b).length &&
      left.every((key) => sameValue((a as never)[key], (b as never)[key]))
    );
  }
  return a === b;
};

/** "Compare versions": the live value against the draft, as one row of the console's diff. */
export const diffRows = (key: string, live: unknown, draft: unknown) => [
  { field: key, path: key, before: valueText(live), after: valueText(draft) },
];

export type ValueField = 'value' | 'reason';

/** What to fix before the value is sent: a value the type takes, new, and a reason. */
export const valueErrors = (text: string, reason: string, row: RemoteKey) => {
  const errors: { field: ValueField; message: MessageKey }[] = [];
  const parsed = parseValue(text, row);
  if (!parsed.ok) errors.push({ field: 'value', message: parsed.message });
  else if (sameValue(parsed.value, row.value)) {
    errors.push({ field: 'value', message: 'admin.remote.error_unchanged' });
  }
  const length = [...reason.trim()].length;
  if (length < LIMITS.reason.min || length > LIMITS.reason.max) {
    errors.push({ field: 'reason', message: 'admin.builder.error_reason' });
  }
  return errors;
};

/** `PUT /config/remote/{key}`: the value and the reason, nothing else (GAP-MOD02-21). */
export const putBody = (value: unknown, reason: string) => ({ value, reason: reason.trim() });
