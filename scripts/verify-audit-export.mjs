// Re-verifies an audit export offline (MOD-01-WRK-02, rule 40, TRX-118): no database, no
// dependencies, Node 24.
//   node scripts/verify-audit-export.mjs <file.csv | file.jsonl>
//
// For every row it checks that
//   1. row_hash = SHA-256(prev_hash, or one zero byte when there is none, then hash_input as UTF-8),
//      the formula of admin_audit_row_hash() (v2, migration 0001);
//   2. hash_input holds the row's own fields: the file shows what was hashed;
//   3. where chain_seq follows the previous row's by one, prev_hash is that row's row_hash.
// A filtered export skips chain positions; a skip is reported, not failed: each row still
// verifies on its own, and only an export without filters can show that none is missing.
// Exit code 0 when every row verifies, 1 when one does not, 2 when the file cannot be read.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The hashed fields, in the order of the hash formula (after the leading 'v2'). */
export const HASHED_COLUMNS = [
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
];
const JSON_COLUMNS = new Set(['before', 'after']);
const HEX = /^[0-9a-f]{64}$/;

/** JSON with every number kept as its source text: ids and sequences are 64-bit. */
const parseExact = (text) =>
  JSON.parse(text, (_key, value, context) =>
    typeof value === 'number' ? { $number: context.source } : value,
  );
const canonical = (value) => JSON.stringify(value);

/** RFC 4180 records; a field is `null` when the cell is empty and unquoted. */
export function parseCsv(text) {
  const records = [];
  let record = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') {
      quoted = true;
      wasQuoted = true;
    } else if (char === ',' || char === '\n' || (char === '\r' && text[i + 1] === '\n')) {
      record.push(field === '' && !wasQuoted ? null : field);
      field = '';
      wasQuoted = false;
      if (char === '\r') i += 1;
      if (char !== ',') {
        records.push(record);
        record = [];
      }
    } else field += char;
  }
  if (quoted) throw new Error('unterminated quoted field');
  if (field !== '' || wasQuoted || record.length > 0) {
    record.push(field === '' && !wasQuoted ? null : field);
    records.push(record);
  }
  return records;
}

/** The formula guard of the CSV removed: a guarded cell is `'` followed by the original value. */
const unguard = (value) => (value !== null && value.startsWith("'") ? value.slice(1) : value);

/** Rows as { column: text | null }; `before` and `after` stay JSON text. */
export function readRows(text, format) {
  if (format === 'jsonl') {
    return text
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        const parsed = JSON.parse(line);
        const raw = parseExact(line);
        const row = {};
        for (const [column, value] of Object.entries(parsed)) {
          row[column] =
            value === null
              ? null
              : JSON_COLUMNS.has(column)
                ? canonical(raw[column])
                : String(value);
        }
        return row;
      });
  }
  const [header, ...records] = parseCsv(text);
  if (!header) return [];
  return records.map((record) => {
    const row = {};
    header.forEach((column, index) => {
      const value = record[index] ?? null;
      row[column] = ['prev_hash', 'row_hash', 'hash_input'].includes(column)
        ? value
        : unguard(value);
    });
    return row;
  });
}

/** The problems of one row against its hash input; empty when the row verifies. */
export function checkRow(row) {
  const problems = [];
  if (!row.hash_input || !row.row_hash) return ['no hash_input or row_hash'];
  if (!HEX.test(row.row_hash)) problems.push('row_hash is not 64 hex characters');
  if (row.prev_hash !== null && !HEX.test(row.prev_hash)) {
    problems.push('prev_hash is not 64 hex characters');
  }
  if (problems.length > 0) return problems;
  const prev = row.prev_hash ? Buffer.from(row.prev_hash, 'hex') : Buffer.from([0]);
  const digest = createHash('sha256')
    .update(Buffer.concat([prev, Buffer.from(row.hash_input, 'utf8')]))
    .digest('hex');
  if (digest !== row.row_hash) problems.push('row_hash does not match the hash of hash_input');
  let hashed;
  try {
    hashed = parseExact(row.hash_input);
  } catch {
    return [...problems, 'hash_input is not JSON'];
  }
  if (!Array.isArray(hashed) || hashed[0] !== 'v2' || hashed.length !== HASHED_COLUMNS.length + 1) {
    return [...problems, 'hash_input is not a v2 hash input'];
  }
  HASHED_COLUMNS.forEach((column, index) => {
    const value = hashed[index + 1];
    const shown = row[column] ?? null;
    let same;
    if (value === null) same = shown === null || shown === '';
    else if (JSON_COLUMNS.has(column))
      same = shown !== null && canonical(parseExact(shown)) === canonical(value);
    else if (typeof value === 'object' && '$number' in value) same = shown === value.$number;
    // An empty CSV cell stands for both NULL and an empty text.
    else same = shown === value || (value === '' && shown === null);
    if (!same) problems.push(`${column} differs from the hashed value`);
  });
  return problems;
}

/** Every row checked, then the links between consecutive positions. */
export function verify(text, format) {
  const rows = readRows(text, format);
  const failures = [];
  const skips = [];
  let previous = null;
  for (const row of rows) {
    const label = `chain_seq ${row.chain_seq ?? '?'}`;
    for (const problem of checkRow(row)) failures.push(`${label}: ${problem}`);
    const seq = /^\d+$/.test(row.chain_seq ?? '') ? BigInt(row.chain_seq) : null;
    if (previous && seq !== null && previous.seq !== null) {
      if (seq <= previous.seq) failures.push(`${label}: not after chain_seq ${previous.seq}`);
      else if (seq === previous.seq + 1n) {
        if (row.prev_hash !== previous.rowHash) {
          failures.push(`${label}: prev_hash is not the row_hash of chain_seq ${previous.seq}`);
        }
      } else skips.push(`not contiguous at ${seq} (after ${previous.seq})`);
    }
    previous = { seq, rowHash: row.row_hash };
  }
  return { rows: rows.length, failures, skips };
}

const main = (argv) => {
  const [path] = argv;
  if (!path || !/\.(csv|jsonl)$/.test(path)) {
    console.error('usage: node scripts/verify-audit-export.mjs <file.csv | file.jsonl>');
    return 2;
  }
  let result;
  try {
    result = verify(readFileSync(path, 'utf8'), path.endsWith('.jsonl') ? 'jsonl' : 'csv');
  } catch (error) {
    console.error(`cannot read the export: ${error.message}`);
    return 2;
  }
  for (const skip of result.skips) console.log(skip);
  for (const failure of result.failures) console.error(failure);
  console.log(
    `${result.rows} rows, ${result.failures.length} failures, ${result.skips.length} skips` +
      (result.skips.length === 0 && result.failures.length === 0 ? ', contiguous' : ''),
  );
  return result.failures.length > 0 ? 1 : 0;
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main(process.argv.slice(2));
}
