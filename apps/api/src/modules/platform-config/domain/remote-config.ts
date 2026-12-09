import type { RemoteConfigValueType } from '@1minitman/db';

/** One `remote_config` row as the config domain needs it [SQL]. */
export interface RemoteConfigRow {
  key: string;
  /** The jsonb value. JSON null means "not set" (MOD-02 rule 2). */
  value: unknown;
  valueType: RemoteConfigValueType;
  isPublic: boolean;
}

const MATCHES: Record<RemoteConfigValueType, (value: unknown) => boolean> = {
  int: (value) => Number.isInteger(value),
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  bool: (value) => typeof value === 'boolean',
  string: (value) => typeof value === 'string',
  json: () => true,
};

/** Whether a set value has the row's `value_type`. JSON null is never a typed value. */
export const hasDeclaredType = (row: RemoteConfigRow): boolean =>
  row.value !== null && MATCHES[row.valueType](row.value);

/**
 * The value a caller may use, or null when the key is not set (MOD-02 rule 2). A value of the
 * wrong type counts as not set too, so the caller's documented safe default applies instead of a
 * value it cannot read; the reader logs it.
 */
export const valueIfSet = (row: RemoteConfigRow): unknown =>
  hasDeclaredType(row) ? row.value : null;

/**
 * The public subset for `GET /v1/config`: only `is_public` rows (MOD-02 rule 1), and a key that
 * is not set is left out rather than sent as null (rule 2).
 */
export const publicConfig = (rows: readonly RemoteConfigRow[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const row of rows) {
    const value = valueIfSet(row);
    if (row.isPublic && value !== null) out[row.key] = value;
  }
  return out;
};
