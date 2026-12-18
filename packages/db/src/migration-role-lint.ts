// The migration role lint (MOD-00-DB-followup-migration-role-lint, P-0639; TRX-423; coordinator,
// 16 Dec 2026). CI migrates a database before it creates the app roles (roles.sql runs after), so a
// migration statement that names an app role fails there (#550, #498). Role grants belong in
// roles.sql, or behind a DO block that checks `pg_roles` first. This reads a migration's text and
// answers where an app role is named in a statement that runs at migrate time: comments and string
// literals are not statements (a `COMMENT ON … IS '… app_admin_api …'` names nothing), a function
// body runs when it is called, never when it is created, and a DO block that consults `pg_roles` is
// guarded. Test support only.

/** The app roles roles.sql creates. */
export const APP_ROLES = [
  'app_api',
  'app_admin_api',
  'app_worker',
  'app_readonly',
  'app_queue',
  'app_backup',
] as const;

const ROLE = new RegExp(`\\b(?:${APP_ROLES.join('|')})\\b`, 'gi');

export interface RoleFinding {
  line: number;
  role: string;
}

/** `text` with the characters from `from` to `to` replaced by spaces, newlines kept. */
const blank = (text: string, from: number, to: number): string =>
  text.slice(0, from) + text.slice(from, to).replace(/[^\n]/g, ' ') + text.slice(to);

/**
 * The text with comments, string literals and the bodies a migration does not run (function and
 * procedure bodies, guarded DO blocks) blanked out, so offsets and line numbers still match.
 * A linear scan: no backtracking expressions.
 */
export const executableText = (sql: string): string => {
  let out = sql;
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (c === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      out = blank(out, i, stop);
      i = stop;
    } else if (c === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      out = blank(out, i, stop);
      i = stop;
    } else if (c === "'") {
      // A string literal; '' inside is an escaped quote, and in an E'…' string so is \'.
      const escapes =
        i > 0 && /[Ee]/.test(sql[i - 1]!) && (i < 2 || !/[A-Za-z0-9_]/.test(sql[i - 2]!));
      let j = i + 1;
      while (j < n) {
        if (escapes && sql[j] === '\\') j += 2;
        else if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j += 1;
      }
      out = blank(out, i, Math.min(j + 1, n));
      i = j + 1;
    } else if (c === '$') {
      // A dollar-quoted body: $tag$ … $tag$.
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(sql[j]!)) j += 1;
      if (sql[j] !== '$') {
        i += 1;
        continue;
      }
      const tag = sql.slice(i, j + 1);
      const end = sql.indexOf(tag, j + 1);
      const stop = end === -1 ? n : end + tag.length;
      const body = sql.slice(j + 1, end === -1 ? n : end);
      // What the body belongs to: the statement text since the last semicolon.
      const before = out.slice(Math.max(0, out.lastIndexOf(';', i) + 1), i);
      const isDo = /^\s*DO(?:\s+LANGUAGE\s+[A-Za-z_]+)?\s*$/i.test(before);
      // A DO block runs now: kept unless it consults pg_roles. Anything else (a function or
      // procedure body) runs only when called: blanked.
      // The DO body's own comments and strings are not statements, nor a guard.
      const inner = isDo ? executableText(body) : '';
      if (!isDo || /\bpg_roles\b/i.test(inner)) {
        out = blank(out, i, stop);
      } else {
        out = out.slice(0, j + 1) + inner + out.slice(j + 1 + inner.length);
      }
      i = stop;
    } else {
      i += 1;
    }
  }
  return out;
};

/** Every app role named in a statement that runs at migrate time, by line (1-based). */
export const roleFindings = (sql: string): RoleFinding[] => {
  const text = executableText(sql);
  const findings: RoleFinding[] = [];
  for (const match of text.matchAll(ROLE)) {
    const line = text.slice(0, match.index).split('\n').length;
    findings.push({ line, role: match[0].toLowerCase() });
  }
  return findings;
};
