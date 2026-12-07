// What an `admin_audit_log` row may hold in `before` and `after` (MOD-01 rule 37, DEC-054,
// 1MM-STD-12 section 7.5 "Audit"). The log is immutable for 7 years and cannot be erased for a
// member, so masking is safe by default:
//   - only changed fields are kept;
//   - a value is written only when its field is known to be plain: listed in PLAIN_FIELDS, named
//     by the caller in `plain`, or an id/timestamp field whose value has that shape;
//   - every other value is `[masked]`; a credential-like field is `[secret]`;
//   - a reveal or evidence view records which fields were shown, never their values.
// A field that is wrongly masked costs an investigator a lookup; a field that is wrongly plain
// can never be removed. Pure, so every module's rows have one shape.

/** Stands in for a credential or its derivative. */
export const AUDIT_SECRET = '[secret]';
/** Stands in for any value not known to be plain. */
export const AUDIT_MASKED = '[masked]';

/**
 * Fields that never hold personal data, across modules: states, workflow keys, flags of the
 * platform's own objects. A module adds its own plain fields per entry with `plain`, never here
 * for one table's sake.
 */
export const PLAIN_FIELDS: ReadonlySet<string> = new Set([
  'status',
  'key',
  'action',
  'result',
  'outcome',
  'reason_code',
  'role_key',
  'permission_key',
  'scope_kind',
  'category_key',
  'group_key',
  'value_type',
  'unit',
  'version',
  'is_active',
  'is_system',
  'requires_reauth',
  'requires_approval',
  'mfa_required',
  'password_change_required',
  'enabled',
  'priority',
  'severity',
]);

const SECRET_WORDS = new Set([
  'password',
  'passwd',
  'passphrase',
  'token',
  'tokens',
  'jwt',
  'secret',
  'secrets',
  'otp',
  'pin',
  'code',
  'codes',
  'hash',
  'enc',
  'encrypted',
  'cipher',
  'ciphertext',
  'totp',
  'webauthn',
  'passkey',
  'recovery',
  'salt',
  'nonce',
  'signature',
  'credential',
  'credentials',
  'cvv',
  'cvc',
  'pan',
  'card',
  'authorization',
  'cookie',
  'key',
]);

const words = (key: string): string[] =>
  key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

const snake = (key: string): string => words(key).join('_');

/**
 * A field whose value is a credential or its derivative: `[secret]` always. `key` alone is a
 * secret word (`signing_key`, `api_key`), except the field named exactly `key`, which on this
 * schema is a config, permission or role key.
 */
export const isSecretField = (key: string): boolean => {
  const parts = words(key);
  if (parts.length === 1 && parts[0] === 'key') return false;
  return parts.some((part) => SECRET_WORDS.has(part));
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * Plain by shape: a reference (`*_id`, `*_ids`) whose value is a UUID, a time
 * (`*_at`) whose value is a timestamp, a `*_count` that is a number. `national_id = "A123"` is
 * not a reference, so it stays masked.
 */
const plainByShape = (key: string, value: unknown): boolean => {
  const last = words(key).at(-1);
  // UUIDs only: an integer `*_id` may be a national or tax number, so a table whose integer
  // ids are plain lists them in `plain`.
  const isRef = (v: unknown) => typeof v === 'string' && UUID.test(v);
  if (last === 'id') return isRef(value) || value === null;
  if (last === 'ids') return Array.isArray(value) && value.every(isRef);
  if (last === 'at')
    return (
      value === null || value instanceof Date || (typeof value === 'string' && ISO_TIME.test(value))
    );
  if (last === 'count')
    return value === null || Number.isInteger(value) || typeof value === 'bigint';
  return false;
};

export interface ShieldOptions {
  /** Extra plain fields for this entry, as the caller's table names them. */
  plain?: readonly string[];
}

const isPlain = (key: string, value: unknown, plain: ReadonlySet<string>): boolean =>
  plain.has(key) ||
  plain.has(snake(key)) ||
  PLAIN_FIELDS.has(snake(key)) ||
  plainByShape(key, value);

const shieldField = (key: string, value: unknown, plain: ReadonlySet<string>): unknown => {
  // The curated list wins over the secret words (`role_key`, `reason_code`); a caller's `plain`
  // does not, so no entry can write a credential by naming it.
  if (PLAIN_FIELDS.has(snake(key))) return plainValue(value);
  if (isSecretField(key)) return AUDIT_SECRET;
  if (!isPlain(key, value, plain)) return AUDIT_MASKED;
  return value instanceof Date ? value.toISOString() : plainValue(value);
};

/** JSON has no BigInt: written as a decimal string. */
const jsonSafe = (value: unknown): unknown => {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  return value;
};

/** A plain field's value: kept if it is a scalar or a list of scalars; anything deeper is masked. */
const plainValue = (raw: unknown): unknown => {
  const value = jsonSafe(raw);
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
  if (
    Array.isArray(value) &&
    value.every((v) => v === null || ['string', 'number', 'boolean'].includes(typeof v))
  ) {
    return value;
  }
  return AUDIT_MASKED;
};

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'bigint'
      ? `${v}n`
      : v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
          )
        : v,
  ) ?? 'undefined';

export interface AuditDiff {
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

/**
 * The changed fields of a row, shielded. A create has no `before`, a delete no `after`; a field
 * present on one side only counts as changed. Nothing changed gives two empty objects.
 */
export const auditDiff = (
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
  options: ShieldOptions = {},
): AuditDiff => {
  if (!before && !after) return { before: null, after: null };
  const plain = new Set(options.plain ?? []);
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const changed = [...keys].filter(
    (key) => !before || !after || canonical(before[key]) !== canonical(after[key]),
  );
  const pick = (side: Record<string, unknown> | null | undefined) =>
    side
      ? Object.fromEntries(
          changed
            .filter((key) => key in side)
            .map((key) => [key, shieldField(key, side[key], plain)]),
        )
      : null;
  return { before: pick(before), after: pick(after) };
};

/**
 * A reveal or evidence view (DEC-054): the row says which fields were shown, sorted and without
 * duplicates; the values stay in their tables, where erasure can reach them.
 */
export const revealRecord = (fields: readonly string[]): { revealed: string[] } => ({
  revealed: [...new Set(fields.map(snake))].sort(),
});
