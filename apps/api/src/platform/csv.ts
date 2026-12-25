// Strict CSV for the admin imports (P-0980, taken out of A23's payouts import, P-0876): records
// split by RFC 4180 quotes, a field a spreadsheet would run as a formula refused, ISO days only.
// The importers (billing payouts, A34 installs) check their own columns on top.

/** Splits the text into records of fields (RFC 4180 quotes; CRLF or LF); null when malformed. */
export const splitCsv = (text: string): string[][] | null => {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quoted) {
      if (ch === '"') {
        if (body[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') {
      // A quote opens only a field (after spaces at most); anywhere else the file is malformed.
      if (field.trim() !== '' || wasQuoted) return null;
      quoted = true;
      wasQuoted = true;
      field = '';
    } else if (ch === ',') {
      record.push(field);
      field = '';
      wasQuoted = false;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && body[i + 1] === '\n') i += 1;
      record.push(field);
      records.push(record);
      record = [];
      field = '';
      wasQuoted = false;
    } else {
      if (wasQuoted && ch.trim() !== '') return null;
      field += ch;
    }
  }
  if (quoted) return null;
  if (field !== '' || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  // Blank lines (a trailing newline among them) are not rows.
  return records.filter((r) => !(r.length === 1 && r[0]!.trim() === ''));
};

/** A field a spreadsheet would run as a formula: starting `=`, `+`, `-`, `@`, a tab or a CR. */
export const CSV_FORMULA = /^[=+\-@\t\r]/;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar day written `YYYY-MM-DD`. */
export const isRealDate = (value: string) => {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};
