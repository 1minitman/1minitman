import { isSensitiveKey } from '../../../platform/redact';

// What an `admin_audit_log` row may hold in `before` and `after` (MOD-01 rule 37, 1MM-STD-12
// section "Audit"): changed fields only; secrets never; personal fields masked unless the action
// is a reveal. Pure, so every module's audit rows are shaped the same way.

/** Stands in for a secret: kept so the diff still shows the field changed, never the value. */
export const AUDIT_SECRET = '[secret]';
/** Stands in for a personal value outside a reveal. */
export const AUDIT_MASKED = '[masked]';

const SECRET_WORDS = new Set([
  'password',
  'passwd',
  'passphrase',
  'token',
  'tokens',
  'jwt',
  'secret',
  'otp',
  'pin',
  'code',
  'codes',
  'hash',
  'enc',
  'encrypted',
  'totp',
  'webauthn',
  'recovery',
  'cvv',
  'cvc',
  'pan',
  'card',
  'authorization',
  'cookie',
]);
const SECRET_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['api', 'key'],
  ['private', 'key'],
  ['secret', 'key'],
  ['access', 'key'],
  ['session', 'key'],
  ['public', 'key'],
];
/** Personal words beyond the logger's list: names and postal addresses. */
const PERSONAL_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['full', 'name'],
  ['display', 'name'],
  ['first', 'name'],
  ['last', 'name'],
  ['legal', 'name'],
  ['postal', 'address'],
  ['home', 'address'],
  ['street', 'address'],
];
const SAFE_LAST_WORDS = new Set(['id', 'ids', 'count', 'at', 'kind', 'required']);

const words = (key: string): string[] =>
  key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

const hasPair = (parts: string[], pairs: ReadonlyArray<readonly [string, string]>) =>
  pairs.some(([a, b]) => parts.some((part, i) => part === a && parts[i + 1] === b));

/** A field whose value is a credential or its derivative: never in the log, not even in a reveal. */
export const isSecretField = (key: string): boolean => {
  const parts = words(key);
  if (SAFE_LAST_WORDS.has(parts.at(-1) ?? '')) return false;
  return parts.some((part) => SECRET_WORDS.has(part)) || hasPair(parts, SECRET_PAIRS);
};

/** A field that identifies or locates a person: masked outside a reveal. */
export const isPersonalField = (key: string): boolean => {
  const parts = words(key);
  if (SAFE_LAST_WORDS.has(parts.at(-1) ?? '')) return false;
  return isSensitiveKey(key) || hasPair(parts, PERSONAL_PAIRS);
};

const MAX_DEPTH = 8;

const shield = (key: string, value: unknown, reveal: boolean, depth: number): unknown => {
  if (isSecretField(key)) return AUDIT_SECRET;
  if (!reveal && isPersonalField(key)) return AUDIT_MASKED;
  return shieldValue(value, reveal, depth + 1);
};

const shieldValue = (value: unknown, reveal: boolean, depth: number): unknown => {
  if (value === null || typeof value !== 'object') return value;
  if (depth > MAX_DEPTH) return AUDIT_MASKED;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return AUDIT_SECRET;
  if (Array.isArray(value)) return value.map((item) => shieldValue(item, reveal, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [
      k,
      shield(k, v, reveal, depth),
    ]),
  );
};

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)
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
 * present on one side only counts as changed. Nothing changed gives two empty objects, so an
 * audited no-op is visible as such.
 */
export const auditDiff = (
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
  { reveal = false }: { reveal?: boolean } = {},
): AuditDiff => {
  if (!before && !after) return { before: null, after: null };
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const changed = [...keys].filter(
    (key) => !before || !after || canonical(before[key]) !== canonical(after[key]),
  );
  const pick = (side: Record<string, unknown> | null | undefined) =>
    side
      ? Object.fromEntries(
          changed
            .filter((key) => key in side)
            .map((key) => [key, shield(key, side[key], reveal, 0)]),
        )
      : null;
  return { before: pick(before), after: pick(after) };
};
