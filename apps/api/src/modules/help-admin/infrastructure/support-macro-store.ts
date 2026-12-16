import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { asProblem } from './db-errors';

// Support reply macros for staff (MOD-14-API-04, P-0572; ADM A27; coordinator, 15 Dec 2026,
// ruling 5): `admin_macros` rows of domain `support` only. A safety macro (MOD-09's, `/macros`) is
// never read or written here: every statement names the domain. Audited `support.macro.*`, apart
// from MOD-09's `macro.*`. The version is `updated_at` in microseconds (`set_updated_at()`).

export interface MacroActor {
  adminId: string;
  context: AuditContext;
}

export interface MacroBody {
  en: string;
  pcm?: string;
  fr?: string;
}

export interface SupportMacro {
  id: string;
  name: string;
  body: MacroBody;
  topic_key: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface MacroInput {
  name?: string;
  body?: MacroBody;
  topic_key?: string | null;
  is_active?: boolean;
}

export interface SupportMacroStore {
  list(active?: boolean): Promise<SupportMacro[]>;
  create(
    actor: MacroActor,
    input: MacroInput & { name: string; body: MacroBody },
  ): Promise<{ macro: SupportMacro; version: string }>;
  /** 404 unknown (or not a support macro), 412 stale; no change writes nothing. */
  patch(
    actor: MacroActor,
    id: string,
    version: string,
    change: MacroInput,
  ): Promise<{ macro: SupportMacro; version: string }>;
  remove(actor: MacroActor, id: string): Promise<void>;
}

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const COLUMNS = sql`
  m.id::text AS id, m.name, m.body, m.topic_key, m.is_active,
  ${iso(sql`m.created_at`)} AS created_at, ${iso(sql`m.updated_at`)} AS updated_at,
  ((extract(epoch FROM m.updated_at) * 1000000)::bigint)::text AS version`;

type Row = SupportMacro & { version: string };
type Exec = Pick<Tx, 'execute'>;

const macroById = async (tx: Exec, id: string, lock = false) => {
  const [row] = (await tx.execute(sql`
    SELECT ${COLUMNS} FROM admin_macros m
     WHERE m.id = ${id}::uuid AND m.domain = 'support'
     ${lock ? sql`FOR UPDATE` : sql``}`)) as unknown as Row[];
  return row ?? null;
};

const split = ({ version, ...macro }: Row) => ({ macro, version });

/** What a macro's audit row records: its name, topic, state and locales, never its text. */
const state = (row: SupportMacro) => ({
  name: row.name,
  topic: row.topic_key,
  is_active: row.is_active,
  locales: Object.keys(row.body).sort(),
});
const PLAIN = ['name', 'topic', 'locales', 'fields'];
const FIELDS = ['name', 'body', 'topic_key', 'is_active'] as const;

const same = (a: unknown, b: unknown) => {
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    return keys.every(
      (k) => (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k],
    );
  }
  return a === b;
};

export const postgresSupportMacroStore = (database: Database): SupportMacroStore => {
  const write = <T>(
    actor: MacroActor,
    fn: (tx: Tx, audit: Parameters<Parameters<typeof withAuditedAdminTx>[2]>[1]) => Promise<T>,
  ) => withAuditedAdminTx(database, actor.context, fn).catch((e: unknown) => asProblem(e));

  return {
    list: async (active) =>
      (
        (await database.db.execute(sql`
          SELECT ${COLUMNS} FROM admin_macros m
           WHERE m.domain = 'support'
             ${active === undefined ? sql`` : sql`AND m.is_active = ${active}`}
           ORDER BY m.name, m.id`)) as unknown as Row[]
      ).map((row) => split(row).macro),

    create: (actor, input) =>
      write(actor, async (tx, audit) => {
        const [row] = (await tx.execute(sql`
          INSERT INTO admin_macros (domain, name, body, topic_key, is_active, created_by)
          VALUES ('support', ${input.name}, ${JSON.stringify(input.body)}::jsonb,
                  ${input.topic_key ?? null}, ${input.is_active ?? true}, ${actor.adminId}::uuid)
          RETURNING id::text AS id`)) as unknown as { id: string }[];
        const created = (await macroById(tx, row!.id))!;
        await audit({
          action: 'support.macro.create',
          targetType: 'admin_macros',
          targetId: created.id,
          after: state(created),
          plain: PLAIN,
        });
        return split(created);
      }),

    async patch(actor, id, version, change) {
      const changed = (row: SupportMacro) =>
        FIELDS.filter((k) => change[k] !== undefined && !same(change[k], row[k]));
      const current = await macroById(database.db, id);
      if (!current) throw new ProblemError('not_found');
      if (current.version !== version) throw new ProblemError('precondition_failed');
      if (changed(current).length === 0) return split(current);
      return write(actor, async (tx, audit) => {
        const row = await macroById(tx, id, true);
        if (!row) throw new ProblemError('not_found');
        if (row.version !== version) throw new ProblemError('precondition_failed');
        const fields = changed(row);
        const sets: SQL[] = [];
        if (fields.includes('name')) sets.push(sql`name = ${change.name}`);
        if (fields.includes('body')) sets.push(sql`body = ${JSON.stringify(change.body)}::jsonb`);
        if (fields.includes('topic_key')) sets.push(sql`topic_key = ${change.topic_key ?? null}`);
        if (fields.includes('is_active')) sets.push(sql`is_active = ${change.is_active}`);
        await tx.execute(sql`
          UPDATE admin_macros SET ${sql.join(sets, sql`, `)}
           WHERE id = ${id}::uuid AND domain = 'support'`);
        const now = (await macroById(tx, id))!;
        await audit({
          action: 'support.macro.update',
          targetType: 'admin_macros',
          targetId: id,
          before: { ...state(row), fields },
          after: { ...state(now), fields },
          plain: PLAIN,
        });
        return split(now);
      });
    },

    remove: (actor, id) =>
      write(actor, async (tx, audit) => {
        const row = await macroById(tx, id, true);
        if (!row) throw new ProblemError('not_found');
        await tx.execute(
          sql`DELETE FROM admin_macros WHERE id = ${id}::uuid AND domain = 'support'`,
        );
        await audit({
          action: 'support.macro.delete',
          targetType: 'admin_macros',
          targetId: id,
          before: state(row),
          after: null,
          plain: PLAIN,
        });
      }),
  };
};
