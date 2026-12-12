// The audit export file (MOD-01-WRK-02, rule 40, TRX-118). One row per audit row, in chain order,
// with every audited field, `prev_hash` and `row_hash` in hex, and `hash_input`: the exact text
// the database hashed, so `scripts/verify-audit-export.mjs` re-verifies the chain without
// PostgreSQL. The display fields are read from the same row the hash was computed on.

/** The columns, in file order: the hashed fields in formula order, then the chain. */
export const AUDIT_EXPORT_COLUMNS = [
  'chain_seq',
  'id',
  'created_at',
  'actor_kind',
  'admin_id',
  'session_id',
  'permission_key',
  'action',
  'target_type',
  'target_id',
  'reason',
  'approval_id',
  'before',
  'after',
  'ip',
  'user_agent',
  'request_id',
  'prev_hash',
  'row_hash',
  'hash_input',
] as const;

export type AuditExportColumn = (typeof AUDIT_EXPORT_COLUMNS)[number];

/**
 * One exported row as text, as the database gave it. `before` and `after` are JSON text
 * (jsonb output), so no number is rounded through a JavaScript value; null is SQL NULL.
 */
export type AuditExportRow = Record<AuditExportColumn, string | null>;

/** Columns whose JSON text is embedded as JSON in a JSONL line, not as a string. */
const JSON_COLUMNS = new Set<AuditExportColumn>(['before', 'after']);
/** Columns never touched by the CSV formula guard: the verifier reads them exactly. */
const EXACT_COLUMNS = new Set<AuditExportColumn>(['prev_hash', 'row_hash', 'hash_input']);

/**
 * Spreadsheet formula guard (TRX-118): a display cell that starts with `=`, `+`, `-`, `@`, a tab,
 * a carriage return or `'` gets one leading `'`. The verifier removes exactly one leading `'`.
 */
export const guardCell = (value: string): string =>
  /^[=+\-@\t\r']/.test(value) ? `'${value}` : value;

/** RFC 4180: quoted when it holds a comma, a quote, CR or LF; quotes doubled. */
export const csvField = (value: string): string =>
  /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;

export const csvHeader = (): string => `${AUDIT_EXPORT_COLUMNS.join(',')}\r\n`;

/** One CSV record; NULL is an empty cell. */
export const csvLine = (row: AuditExportRow): string =>
  `${AUDIT_EXPORT_COLUMNS.map((column) => {
    const value = row[column];
    if (value === null) return '';
    return csvField(EXACT_COLUMNS.has(column) ? value : guardCell(value));
  }).join(',')}\r\n`;

/** One JSONL line: strings as JSON strings, `before` and `after` as the JSON they hold. */
export const jsonLine = (row: AuditExportRow): string =>
  `{${AUDIT_EXPORT_COLUMNS.map((column) => {
    const value = row[column];
    const encoded =
      value === null ? 'null' : JSON_COLUMNS.has(column) ? value : JSON.stringify(value);
    return `${JSON.stringify(column)}:${encoded}`;
  }).join(',')}}\n`;

export const CONTENT_TYPES = {
  csv: 'text/csv; charset=utf-8',
  jsonl: 'application/x-ndjson',
} as const;

/** `audit/{export_id}.{csv|jsonl}`: one key per export, so a retry replaces the same object. */
export const auditExportKey = (exportId: string, format: 'csv' | 'jsonl') =>
  `audit/${exportId}.${format}`;
