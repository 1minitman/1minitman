import { is, SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect, PgTable } from 'drizzle-orm/pg-core';
import type postgres from 'postgres';

// Schema lint [ADM §4]: the Drizzle models in src/schema/ are hand-curated, so they can drift from
// the SQL migrations, which own the schema. The lint compares every model with the catalogue of a
// migrated database and reports each table or column the migrations do not have, and each type,
// nullability or default the model states differently (a default both sides state is compared
// after normalising casts, quoting and case, P-0397). It never changes the database.

/** One column as the migrated database has it. */
export interface CatalogueColumn {
  /** format_type() of the column type, e.g. `timestamp with time zone`, `iso_country`. */
  type: string;
  /** For a column typed with a DOMAIN, format_type() of the domain's base type, e.g. `text`. */
  baseType: string | null;
  notNull: boolean;
  hasDefault: boolean;
  /** pg_get_expr() of the column default, e.g. `now()`, `'{}'::jsonb`; null without one. */
  defaultExpr?: string | null;
}

/** Tables of the migrated database: `schema.table` → column name → column. */
export type Catalogue = Map<string, Map<string, CatalogueColumn>>;

export type LintProblem =
  | 'missing-table'
  | 'missing-column'
  | 'type-mismatch'
  | 'nullability-mismatch'
  | 'default-missing'
  | 'default-mismatch';

export interface LintFinding {
  problem: LintProblem;
  table: string;
  column?: string;
  message: string;
}

/** Every Drizzle table among the exports of a module (for example `./schema`). */
export const collectTables = (exports: Record<string, unknown>): PgTable[] =>
  Object.values(exports).filter((value): value is PgTable => is(value, PgTable));

// Short names Drizzle may print for a type, mapped to the name format_type() uses.
const ALIASES: Record<string, string> = {
  int: 'integer',
  int2: 'smallint',
  int4: 'integer',
  int8: 'bigint',
  serial: 'integer',
  smallserial: 'smallint',
  bigserial: 'bigint',
  bool: 'boolean',
  float4: 'real',
  float8: 'double precision',
  decimal: 'numeric',
  varchar: 'character varying',
  char: 'character',
  timestamp: 'timestamp without time zone',
  timestamptz: 'timestamp with time zone',
  time: 'time without time zone',
  timetz: 'time with time zone',
};

/** Lower case, no spaces inside modifiers, aliases resolved: `numeric(10, 2)` → `numeric(10,2)`. */
export const normaliseType = (type: string): string => {
  const compact = type
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\s*([(,[\]])\s*/g, '$1')
    // Keep the space after `)`: `timestamp(3) with time zone`.
    .replace(/\s+\)/g, ')');
  const match = /^([a-z_][a-z0-9_ ]*?)((?:\(.*\))?)((?:\[\])*)$/.exec(compact);
  if (!match) return compact;
  const [, name = '', modifier = '', array = ''] = match;
  const expanded = ALIASES[name] ?? name;
  // PostgreSQL prints a time precision before the zone: `timestamp(3) without time zone`.
  const zoned = /^(timestamp|time) (with(?:out)? time zone)$/.exec(expanded);
  if (zoned && modifier) return `${zoned[1]}${modifier} ${zoned[2]}${array}`;
  return `${expanded}${modifier}${array}`;
};

const withoutModifier = (type: string) => type.replace(/\(.*\)/, '');

/** A cast as PostgreSQL prints one: `::text`, `::character varying(8)`, `::timestamp with time zone`, `::text[]`. */
const CAST =
  /::(?:"[^"]+"|[a-z_][a-z0-9_]*(?: (?:varying|precision|with time zone|without time zone))*)(?:\(\d+(?:,\s*\d+)?\))?(?:\[\])*/gi;

/** Splits SQL text into quoted string literals and the code between them. */
const segments = (text: string): { quoted: boolean; text: string }[] =>
  text.split(/('(?:[^']|'')*')/).map((part, i) => ({ quoted: i % 2 === 1, text: part }));

/** A quoted literal in one form: a number unquoted, JSON compacted with sorted keys. */
const canonicalLiteral = (literal: string): string => {
  const body = literal.slice(1, -1).replace(/''/g, "'");
  if (/^-?\d+(\.\d+)?$/.test(body)) return body;
  if (/^[[{]/.test(body)) {
    try {
      const sortKeys = (value: unknown): unknown =>
        Array.isArray(value)
          ? value.map(sortKeys)
          : value && typeof value === 'object'
            ? Object.fromEntries(
                Object.keys(value)
                  .sort()
                  .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
              )
            : value;
      return `'${JSON.stringify(sortKeys(JSON.parse(body))).replace(/'/g, "''")}'`;
    } catch {
      // Not JSON (an array literal like '{a,b}'): kept as written.
    }
  }
  return literal;
};

/**
 * A default expression in one form, so a cosmetic difference is not a drift: casts dropped,
 * keywords lower case and spacing collapsed outside literals, outer parentheses removed,
 * `CURRENT_TIMESTAMP` as `now()`, an empty `ARRAY[]` as `'{}'`, numbers unquoted, JSON compact.
 */
export const normaliseDefault = (expr: string): string => {
  let out = segments(expr)
    .map((part) =>
      part.quoted
        ? part.text
        : part.text
            .replace(CAST, '')
            .toLowerCase()
            .replace(/\s+/g, ' ')
            .replace(/\s*([(),])\s*/g, '$1'),
    )
    .join('')
    .trim();
  for (;;) {
    const inner = /^\((.*)\)$/.exec(out)?.[1];
    // Only one pair around the whole expression: `(a)||(b)` keeps its parentheses.
    if (inner === undefined || !balanced(inner)) break;
    out = inner.trim();
  }
  out = out.replace(/^current_timestamp$/, 'now()').replace(/^array\[\]$/, "'{}'");
  return segments(out)
    .map((part) => (part.quoted ? canonicalLiteral(part.text) : part.text))
    .join('');
};

const balanced = (text: string): boolean => {
  let depth = 0;
  for (const part of segments(text)) {
    if (part.quoted) continue;
    for (const ch of part.text) {
      depth += ch === '(' ? 1 : ch === ')' ? -1 : 0;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
};

const dialect = new PgDialect();

/** A PostgreSQL array literal of scalar elements: `{}`, `{a,"b c"}`; undefined for nested ones. */
const arrayLiteral = (values: readonly unknown[]): string | undefined => {
  const items: string[] = [];
  for (const value of values) {
    if (typeof value === 'number' || typeof value === 'boolean') items.push(String(value));
    else if (typeof value === 'string')
      items.push(
        /^[A-Za-z0-9_.-]+$/.test(value) ? value : `"${value.replace(/(["\\])/g, '\\$1')}"`,
      );
    else return undefined;
  }
  return `{${items.join(',')}}`;
};

/**
 * The model's SQL default as text, or undefined when it cannot be compared: a SQL default with
 * parameters, or a value of a kind PostgreSQL would print differently. A JS array on an array
 * column is a PostgreSQL array literal (`'{}'`); on a JSON column it is JSON.
 */
export const modelDefaultSql = (value: unknown, sqlType = ''): string | undefined => {
  if (is(value, SQL)) {
    const query = dialect.sqlToQuery(value);
    return query.params.length === 0 ? query.sql : undefined;
  }
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && sqlType.endsWith('[]')) {
    const literal = arrayLiteral(value);
    return literal === undefined ? undefined : `'${literal.replace(/'/g, "''")}'`;
  }
  if (value && typeof value === 'object') return `'${JSON.stringify(value).replace(/'/g, "''")}'`;
  return undefined;
};

/**
 * True when the model type names the database type. A model type without a modifier matches the
 * same type with one (`numeric` matches `numeric(10,2)`); a domain matches by name or base type.
 */
export const typeMatches = (modelType: string, column: CatalogueColumn): boolean => {
  const model = normaliseType(modelType);
  const hasModifier = model !== withoutModifier(model);
  return [column.type, column.baseType]
    .filter((type): type is string => Boolean(type))
    .map(normaliseType)
    .some((db) => db === model || (!hasModifier && withoutModifier(db) === model));
};

/** Compares the models with the catalogue. An empty list means no drift. */
export const lintModels = (tables: readonly PgTable[], catalogue: Catalogue): LintFinding[] => {
  const findings: LintFinding[] = [];
  for (const table of tables) {
    const config = getTableConfig(table);
    const name = `${config.schema ?? 'public'}.${config.name}`;
    const columns = catalogue.get(name);
    if (!columns) {
      findings.push({
        problem: 'missing-table',
        table: name,
        message: `model names table ${name}, which the migrations do not create`,
      });
      continue;
    }
    for (const column of config.columns) {
      const where = `${name}.${column.name}`;
      const db = columns.get(column.name);
      if (!db) {
        findings.push({
          problem: 'missing-column',
          table: name,
          column: column.name,
          message: `model names column ${where}, which the migrations do not have`,
        });
        continue;
      }
      const modelType = column.getSQLType();
      if (!typeMatches(modelType, db)) {
        findings.push({
          problem: 'type-mismatch',
          table: name,
          column: column.name,
          message: `${where} is ${db.type} in the database but ${modelType} in the model`,
        });
      }
      if (column.notNull !== db.notNull) {
        findings.push({
          problem: 'nullability-mismatch',
          table: name,
          column: column.name,
          message: `${where} is ${db.notNull ? 'NOT NULL' : 'nullable'} in the database but ${column.notNull ? 'NOT NULL' : 'nullable'} in the model`,
        });
      }
      // Only a SQL default matters here: $defaultFn values are produced by the client.
      if (column.default !== undefined && !db.hasDefault) {
        findings.push({
          problem: 'default-missing',
          table: name,
          column: column.name,
          message: `model gives ${where} a default, which the database does not have`,
        });
      } else if (column.default !== undefined && db.defaultExpr) {
        // Both state one: they must say the same thing (P-0397), after normalising.
        const model = modelDefaultSql(column.default, modelType);
        if (model !== undefined && normaliseDefault(model) !== normaliseDefault(db.defaultExpr)) {
          findings.push({
            problem: 'default-mismatch',
            table: name,
            column: column.name,
            message: `${where} defaults to ${db.defaultExpr} in the database but ${model} in the model`,
          });
        }
      }
    }
  }
  return findings;
};

/**
 * Reads tables, partitioned tables, views and their columns from the connected database. The
 * system catalogue is readable by every login, so any of the application logins will do.
 */
export const readCatalogue = async (sql: postgres.Sql): Promise<Catalogue> => {
  const rows = await sql<
    {
      schema: string;
      table: string;
      column: string;
      type: string;
      base_type: string | null;
      not_null: boolean;
      has_default: boolean;
      default_expr: string | null;
    }[]
  >`
    SELECT n.nspname AS schema,
           c.relname AS table,
           a.attname AS column,
           format_type(a.atttypid, a.atttypmod) AS type,
           CASE WHEN t.typtype = 'd' THEN format_type(t.typbasetype, t.typtypmod) END AS base_type,
           a.attnotnull AS not_null,
           a.atthasdef AS has_default,
           pg_get_expr(d.adbin, d.adrelid) AS default_expr
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE c.relkind IN ('r', 'p', 'v', 'm')
       AND a.attnum > 0
       AND NOT a.attisdropped
       AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       AND n.nspname NOT LIKE 'pg_toast%'`;
  const catalogue: Catalogue = new Map();
  for (const row of rows) {
    const key = `${row.schema}.${row.table}`;
    let columns = catalogue.get(key);
    if (!columns) catalogue.set(key, (columns = new Map<string, CatalogueColumn>()));
    columns.set(row.column, {
      type: row.type,
      baseType: row.base_type,
      notNull: row.not_null,
      hasDefault: row.has_default,
      defaultExpr: row.default_expr,
    });
  }
  return catalogue;
};
