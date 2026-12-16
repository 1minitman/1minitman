import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEMPLATE_COPY } from './notification-copy';

// P-0585 (MOD-11-QA-followup-sql-notification-args-check): a migration that queues a notification
// in SQL passes the arguments its template's copy takes (TRX-176: "The enqueuer passes exactly
// these in the outbox row's params"). Delivery fails a row whose copy names an argument the row
// does not supply (`render_failed:<name>`, terminal), so a missing one loses the message: N31 and
// N32 were written with `group_id` and `group_name` but no `group` (found in P-0584).
// `notifications/enqueue-arguments.test.ts` (apps/api) reads the TypeScript enqueuers; this reads
// the SQL ones.
//
// The check reads each `INSERT INTO notifications` statement of packages/db/migrations: the
// template codes it names (a quoted code of TEMPLATE_COPY, as `t.code = 'N31'` or a literal) and
// the keys of its `jsonb_build_object(...)` params. A sealed `<name>_enc` key supplies `<name>`;
// `link` is supplied by delivery from the deep link, as in the TypeScript check. A statement this
// cannot read (no code, or params that are not one `jsonb_build_object`) fails, so a new SQL
// enqueuer is never skipped silently.

const MIGRATIONS = join(import.meta.dir, '../../db/migrations');

/**
 * SQL enqueuers known to miss arguments, by `<file>:<code>`, each with its gap. The test fails
 * when one starts passing, so the entry is removed with the fix.
 */
const KNOWN_MISSING: Record<string, { missing: string[]; gap: string }> = {};

interface Site {
  where: string;
  codes: string[];
  keys: string[] | null;
}

const CODES = new Set(Object.keys(TEMPLATE_COPY));

/** The argument list of the first `jsonb_build_object(` in `text`, by balanced parentheses. */
const buildObjectArgs = (text: string): string | null => {
  const start = text.indexOf('jsonb_build_object(');
  if (start < 0) return null;
  let depth = 0;
  for (let i = start + 'jsonb_build_object'.length; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(start + 'jsonb_build_object('.length, i);
    }
  }
  return null;
};

/** Splits on top-level commas (outside parentheses and quotes). */
const topLevel = (args: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let current = '';
  for (const ch of args) {
    if (ch === "'") quoted = !quoted;
    if (!quoted && ch === '(') depth += 1;
    if (!quoted && ch === ')') depth -= 1;
    if (!quoted && depth === 0 && ch === ',') {
      parts.push(current.trim());
      current = '';
    } else current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
};

/** The `INSERT INTO notifications` statements of one SQL text (schema-qualified or quoted too). */
const statementSites = (file: string, text: string): Site[] => {
  const sql = text
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');
  const found: Site[] = [];
  const pattern = /INSERT\s+INTO\s+(?:"?public"?\s*\.\s*)?"?notifications"?(?![\w"])/gi;
  for (let match = pattern.exec(sql); match; match = pattern.exec(sql)) {
    const end = sql.indexOf(';', match.index);
    const statement = sql.slice(match.index, end < 0 ? undefined : end);
    const codes = [...statement.matchAll(/'([A-Z][0-9]{2,3})'/g)]
      .map((m) => m[1]!)
      .filter((code) => CODES.has(code));
    const args = buildObjectArgs(statement);
    const parts = args === null ? null : topLevel(args);
    const keys =
      parts === null || parts.length % 2 !== 0
        ? null
        : parts
            .filter((_, i) => i % 2 === 0)
            .map((key) => /^'([a-z][a-z0-9_]*)'$/.exec(key)?.[1] ?? '');
    const line = sql.slice(0, match.index).split('\n').length;
    found.push({
      where: `${file}:${line}`,
      codes: [...new Set(codes)],
      keys: keys && keys.every(Boolean) ? keys : null,
    });
  }
  return found;
};

/** One statement's verdict: unreadable, or the arguments each of its templates misses. */
const verdictOf = (site: Site): 'unreadable' | Record<string, string[]> => {
  if (site.codes.length === 0 || site.keys === null) return 'unreadable';
  const supplied = new Set(site.keys.map((key) => key.replace(/_enc$/, '')));
  const missing: Record<string, string[]> = {};
  for (const code of site.codes) {
    const needed = TEMPLATE_COPY[code as keyof typeof TEMPLATE_COPY]!.arguments.filter(
      (name) => name !== 'link' && !supplied.has(name),
    );
    if (needed.length > 0) missing[code] = [...needed];
  }
  return missing;
};

/** Every `INSERT INTO notifications` statement of the migrations. */
const sites = (): Site[] =>
  readdirSync(MIGRATIONS)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .flatMap((file) => statementSites(file, readFileSync(join(MIGRATIONS, file), 'utf8')));

describe('SQL notification enqueuers pass their copy arguments (TRX-176)', () => {
  test('every INSERT INTO notifications of the migrations names its template and builds its params readably', () => {
    expect(
      sites()
        .filter((site) => verdictOf(site) === 'unreadable')
        .map((s) => s.where),
    ).toEqual([]);
  });

  test("each migration statement's params cover the copy's arguments, apart from the known gaps", () => {
    const missing: Record<string, string[]> = {};
    for (const site of sites()) {
      const verdict = verdictOf(site);
      if (verdict === 'unreadable') continue;
      for (const [code, names] of Object.entries(verdict)) {
        missing[`${site.where.split(':')[0]}:${code}`] = names;
      }
    }
    expect(missing).toEqual(
      Object.fromEntries(Object.entries(KNOWN_MISSING).map(([k, v]) => [k, v.missing])),
    );
  });

  test('the reader and the check on fixtures: a missing argument, a sealed one, a qualified name, the unreadable', () => {
    const one = (sql: string) => {
      const [site] = statementSites('fixture.sql', sql);
      return site ? verdictOf(site) : 'no statement';
    };
    const n32 = (params: string) => `
      INSERT INTO notifications (user_id, template_code, channel, locale, params, dedupe_key)
      SELECT p_user, t.code, ch, u.locale, ${params}, 'k'
        FROM notification_templates t, unnest(t.channels) AS ch, users u
       WHERE t.code = 'N32' AND u.id = p_user
      ON CONFLICT DO NOTHING;`;
    expect({
      preFix: one(n32("jsonb_build_object('group_id', p_group, 'group_name', g.name)")),
      fixed: one(n32("jsonb_build_object('group', g.name, 'group_id', coalesce(a, (b)))")),
      sealed: one(
        "INSERT INTO notifications (params) SELECT jsonb_build_object('name_enc', x) WHERE t.code = 'N05';",
      ),
      qualified: one(
        `INSERT INTO "public"."notifications" (params) SELECT jsonb_build_object('x', 1) WHERE t.code = 'N32';`,
      ),
      noCode: one("INSERT INTO notifications (params) SELECT jsonb_build_object('group', g.name);"),
      notOneObject: one("INSERT INTO notifications (params) SELECT v_params WHERE t.code = 'N32';"),
      otherTable: one('INSERT INTO notifications_log (x) VALUES (1);'),
    }).toEqual({
      preFix: { N32: ['group'] },
      fixed: {},
      sealed: {},
      qualified: { N32: ['group'] },
      noCode: 'unreadable',
      notOneObject: 'unreadable',
      otherTable: 'no statement',
    });
  });
});
