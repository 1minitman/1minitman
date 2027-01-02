import {
  AdminSanctionReasonCreateSchema,
  AdminSanctionReasonPatchSchema,
} from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import {
  withAuditedAdminTx,
  type ApprovalExecutor,
  type ApprovalFields,
  type ApprovalRegistry,
} from '../../admin-access';
import type {
  FieldRefusal,
  MacroCreateInput,
  MacroListQuery,
  MacroPatchInput,
  MacroStore,
  MacroView,
  ReasonChange,
  ReasonStore,
  ReasonView,
} from '../application/ports';
import {
  isBundledKey,
  MACRO_CREATE,
  MACRO_DELETE,
  MACRO_UPDATE,
  permanentProblem,
  REASON_CREATE,
  REASON_UPDATE,
  reasonEtag,
  SANCTIONS_MANAGE,
  type FieldProblem,
  type ReasonRow,
} from '../domain/catalogue';

// A17 reason codes and A14 safety macros in PostgreSQL (MOD-09-API-09c, P-0501; TRX-290). Reads use
// the plain admin pool; reason changes are the approval executors' writes, macro changes are
// audited in their own transaction.

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const field = (problem: FieldProblem): FieldRefusal => ({
  code: 'validation',
  details: { errors: [problem] },
});

/** A UNIQUE violation anywhere in the cause chain (the driver error is wrapped by Drizzle). */
const isUniqueViolation = (error: unknown): boolean => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === '23505') return true;
  }
  return false;
};

/** GAP-MOD09-74: a copy key of the shipped catalogue, or a published English row of A26. */
const knownKey = async (tx: Tx, key: string): Promise<boolean> => {
  if (isBundledKey(key)) return true;
  const [row] = await tx.execute<{ ok: boolean }>(sql`
    SELECT true AS ok FROM i18n_strings
     WHERE key = ${key} AND locale = 'en' AND status = 'published'`);
  return Boolean(row);
};

const unknownKey = (path: string): FieldProblem => ({
  path,
  code: 'not_allowed',
  message: 'Not a copy key of the catalogue',
});

// ---- Reason codes ------------------------------------------------------------------------------

const REASON_COLUMNS = sql`code, category, label_key, member_message_key, is_permanent, is_active,
  sort::int AS sort, member_warning_key`;

const lockReason = async (tx: Tx, code: string | null): Promise<ReasonRow | undefined> => {
  if (!code) return undefined;
  const [row] = await tx.execute<ReasonRow>(sql`
    SELECT ${REASON_COLUMNS} FROM decision_reasons
     WHERE domain = 'sanction' AND code = ${code} FOR UPDATE`);
  return row;
};

/**
 * What a reason change may not do, checked when asked and again when approved: the permanent
 * prefix (the table CHECK), copy keys outside the catalogue, a code in use (create), and
 * retiring a code an active safety macro still uses (GAP-MOD09-74; the macros come first).
 */
const reasonProblems = async (
  tx: Tx,
  change: ReasonChange,
  stored: ReasonRow | null,
): Promise<FieldRefusal | null> => {
  if (!stored) {
    const [taken] = await tx.execute<{ ok: boolean }>(sql`
      SELECT true AS ok FROM decision_reasons WHERE domain = 'sanction' AND code = ${change.code}`);
    if (taken) return { code: 'duplicate', details: { detail: 'This reason code exists.' } };
  }
  const permanent = permanentProblem(change.code, change.is_permanent);
  if (permanent) return field(permanent);
  // Only keys the change sets are checked: a stored key stays as it is (GAP-MOD09-74).
  if (change.label_key !== stored?.label_key && !(await knownKey(tx, change.label_key))) {
    return field(unknownKey('label_key'));
  }
  const message = change.member_message_key;
  if (
    message !== null &&
    message !== stored?.member_message_key &&
    !(await knownKey(tx, message))
  ) {
    return field(unknownKey('member_message_key'));
  }
  // P-1483 (TRX-1258): the warning text, checked as the member text is.
  const warning = change.member_warning_key;
  if (
    warning !== null &&
    warning !== stored?.member_warning_key &&
    !(await knownKey(tx, warning))
  ) {
    return field(unknownKey('member_warning_key'));
  }
  if (stored?.is_active && !change.is_active) {
    const [used] = await tx.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM admin_macros
       WHERE domain = 'safety' AND is_active AND reason_code = ${change.code}`);
    if (used && used.count > 0) {
      return {
        code: 'illegal_state',
        details: {
          detail: `${used.count} active safety macro(s) use this code; change or retire them first.`,
        },
      };
    }
  }
  return null;
};

type ReasonCreateChange = Omit<
  ReasonChange,
  'is_active' | 'member_message_key' | 'member_warning_key'
> &
  ApprovalFields & {
    member_message_key?: string | undefined;
    member_warning_key?: string | undefined;
  };

/** A new sanction reason code, once a second admin approves it (GAP-MOD09-72). */
export const reasonCreateExecutor: ApprovalExecutor<ReasonCreateChange> = {
  action: REASON_CREATE,
  permissionKey: SANCTIONS_MANAGE,
  targetType: 'decision_reasons',
  parse: (change) => {
    const parsed = AdminSanctionReasonCreateSchema.safeParse({
      reason: 'stored change',
      ...(change as object),
    });
    if (!parsed.success) return null;
    const { reason: _reason, ...fields } = parsed.data;
    return fields as ReasonCreateChange;
  },
  current: () => Promise.resolve({}),
  check: (tx, _targetId, change) =>
    reasonProblems(
      tx,
      {
        ...change,
        member_message_key: change.member_message_key ?? null,
        member_warning_key: change.member_warning_key ?? null,
        is_active: true,
      },
      null,
    ),
  async execute(tx, { change }) {
    await tx.execute(sql`
      INSERT INTO decision_reasons (domain, code, category, label_key, member_message_key,
                                    is_permanent, sort, member_warning_key)
      VALUES ('sanction', ${change.code}, ${change.category}, ${change.label_key},
              ${change.member_message_key ?? null}, ${change.is_permanent}, ${change.sort},
              ${change.member_warning_key ?? null})`);
    return {
      before: {},
      after: { code: change.code, category: change.category, is_permanent: change.is_permanent },
      plain: ['code', 'category', 'is_permanent'],
    };
  },
};

type ReasonUpdateChange = Partial<Omit<ReasonChange, 'code' | 'is_permanent'>> & ApprovalFields;

const merged = (stored: ReasonRow, change: ReasonUpdateChange): ReasonChange => ({
  ...stored,
  ...Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined)),
});

/**
 * A changed or retired reason code (the code itself never changes). `current` is the row's
 * ETag, so an approval that another change overtook is refused (GAP-MOD09-73).
 */
export const reasonUpdateExecutor: ApprovalExecutor<ReasonUpdateChange> = {
  action: REASON_UPDATE,
  permissionKey: SANCTIONS_MANAGE,
  targetType: 'decision_reasons',
  parse: (change) => {
    const parsed = AdminSanctionReasonPatchSchema.safeParse({
      reason: 'stored change',
      ...(change as object),
    });
    if (!parsed.success) return null;
    const { reason: _reason, ...fields } = parsed.data;
    return fields as ReasonUpdateChange;
  },
  async current(tx, code) {
    const row = await lockReason(tx, code);
    return row ? { etag: reasonEtag(row) } : null;
  },
  async check(tx, code, change) {
    const stored = await lockReason(tx, code);
    if (!stored) return { code: 'not_found' };
    return reasonProblems(tx, merged(stored, change), stored);
  },
  async execute(tx, { targetId, change }) {
    const stored = await lockReason(tx, targetId);
    if (!stored) throw new ProblemError('not_found');
    const next = merged(stored, change);
    await tx.execute(sql`
      UPDATE decision_reasons
         SET category = ${next.category}, label_key = ${next.label_key},
             member_message_key = ${next.member_message_key}, is_active = ${next.is_active},
             sort = ${next.sort}, member_warning_key = ${next.member_warning_key}
       WHERE domain = 'sanction' AND code = ${stored.code}`);
    return {
      before: { category: stored.category, is_active: stored.is_active, sort: stored.sort },
      after: { category: next.category, is_active: next.is_active, sort: next.sort },
      plain: ['category', 'is_active', 'sort'],
    };
  },
};

/** Registers the two reason-code executors with the MOD-01 engine (start-up). */
export const registerReasonExecutors = (registry: ApprovalRegistry): void => {
  registry.register(reasonCreateExecutor);
  registry.register(reasonUpdateExecutor);
};

const toReason = ({
  pending_approval_id,
  ...row
}: ReasonRow & { pending_approval_id: string | null }): ReasonView => ({
  ...row,
  etag: reasonEtag(row),
  pending_approval_id,
});

export const postgresReasonStore = (database: Database): ReasonStore => ({
  // P-1204 (GAP-MOD09-93): each code with the change to it waiting for a second admin, if any:
  // the newest pending update not past its expiry (an expired one can no longer be approved).
  async list() {
    const rows = await database.db.execute<ReasonRow & { pending_approval_id: string | null }>(sql`
      SELECT ${REASON_COLUMNS}, pending.id::text AS pending_approval_id
        FROM decision_reasons
        LEFT JOIN LATERAL (
          SELECT a.id FROM admin_approvals a
           WHERE a.target_type = 'decision_reasons' AND a.action = ${REASON_UPDATE}
             AND a.target_id = decision_reasons.code
             AND a.status = 'pending' AND a.expires_at > now()
           ORDER BY a.requested_at DESC LIMIT 1) pending ON true
       WHERE domain = 'sanction' ORDER BY sort, code`);
    return rows.map(toReason);
  },

  async etag(code) {
    const [row] = await database.db.execute<ReasonRow>(sql`
      SELECT ${REASON_COLUMNS} FROM decision_reasons
       WHERE domain = 'sanction' AND code = ${code}`);
    if (!row) throw new ProblemError('not_found');
    return reasonEtag(row);
  },
});

// ---- Safety macros -----------------------------------------------------------------------------

type MacroRow = {
  id: string;
  domain: MacroView['domain'];
  name: string;
  case_kinds: MacroView['case_kinds'];
  decision: MacroView['decision'];
  reason_code: string | null;
  member_message_key: string | null;
  duration_hours: number | null;
  restriction_scope: MacroView['restriction_scope'];
  note_template: string | null;
  is_active: boolean;
  updated_at: string;
};

const MACRO_COLUMNS = sql`id::text AS id, domain, name, case_kinds::text[] AS case_kinds,
  decision::text AS decision, reason_code, member_message_key, duration_hours, restriction_scope,
  note_template, is_active, ${iso(sql`updated_at`)} AS updated_at`;

const lockMacro = async (tx: Tx, id: string): Promise<MacroRow> => {
  const [row] = await tx.execute<MacroRow>(sql`
    SELECT ${MACRO_COLUMNS} FROM admin_macros
     WHERE id = ${id}::uuid AND domain = 'safety' FOR UPDATE`);
  if (!row) throw new ProblemError('not_found');
  return row;
};

/** The fields a safety macro stores, whole (a patch is merged over the row first). */
type MacroFields = Omit<MacroRow, 'id' | 'domain' | 'updated_at' | 'decision' | 'reason_code'> & {
  decision: NonNullable<MacroRow['decision']>;
  reason_code: string;
};

const refuse = (problem: FieldProblem): never => {
  throw new ProblemError('validation', { errors: [problem] });
};

/**
 * A macro that is active, or whose reason changes, names an active sanction reason; a message key
 * it sets is a copy key of the catalogue. What it keeps unchanged is not checked again.
 */
const checkMacro = async (
  tx: Tx,
  fields: MacroFields,
  stored: Pick<MacroRow, 'reason_code' | 'member_message_key'> | null,
): Promise<void> => {
  if (fields.is_active || fields.reason_code !== stored?.reason_code) {
    const [reason] = await tx.execute<{ ok: boolean }>(sql`
      SELECT true AS ok FROM decision_reasons
       WHERE domain = 'sanction' AND code = ${fields.reason_code} AND is_active`);
    if (!reason) {
      refuse({ path: 'reason_code', code: 'not_allowed', message: 'Unknown or inactive reason' });
    }
  }
  const message = fields.member_message_key;
  if (
    message !== null &&
    message !== stored?.member_message_key &&
    !(await knownKey(tx, message))
  ) {
    refuse(unknownKey('member_message_key'));
  }
};

const textArray = (values: readonly string[] | null) =>
  values === null ? null : `{${values.join(',')}}`;

const duplicateName = (): ProblemError =>
  new ProblemError('duplicate', { detail: 'A safety macro with this name exists.' });

const macroAudit = (
  row: Pick<MacroRow, 'id' | 'name' | 'decision' | 'reason_code' | 'is_active'>,
) => ({
  id: row.id,
  name: row.name,
  decision: row.decision,
  reason_code: row.reason_code,
  is_active: row.is_active,
});
const MACRO_PLAIN = ['id', 'name', 'decision', 'reason_code', 'is_active'];

/** A safety macro applies to every kind when it names none (`case_kinds` empty). */
export const postgresMacroStore = (database: Database): MacroStore => ({
  async list(query: MacroListQuery) {
    const rows = await database.db.execute<MacroRow>(sql`
      SELECT ${MACRO_COLUMNS} FROM admin_macros
       WHERE domain = 'safety'
         ${
           query.case_kind
             ? sql`AND (cardinality(case_kinds) = 0
                    OR ${query.case_kind}::case_kind_t = ANY (case_kinds))`
             : sql``
         }
         ${query.active === undefined ? sql`` : sql`AND is_active = ${query.active}`}
       ORDER BY name, id`);
    return [...rows];
  },

  async create(context, input: MacroCreateInput) {
    const fields: MacroFields = {
      name: input.name,
      case_kinds: input.case_kinds,
      decision: input.decision,
      reason_code: input.reason_code,
      member_message_key: input.member_message_key ?? null,
      duration_hours: input.duration_hours ?? null,
      restriction_scope: input.restriction_scope ?? null,
      note_template: input.note_template ?? null,
      is_active: input.is_active,
    };
    try {
      return await withAuditedAdminTx(database, context, async (tx, audit) => {
        await checkMacro(tx, fields, null);
        const [made] = await tx.execute<MacroRow>(sql`
          INSERT INTO admin_macros (domain, name, case_kinds, decision, reason_code,
                                    member_message_key, duration_hours, restriction_scope,
                                    note_template, is_active, created_by)
          VALUES ('safety', ${fields.name}, ${textArray(fields.case_kinds)}::case_kind_t[],
                  ${fields.decision}::moderation_action_t, ${fields.reason_code},
                  ${fields.member_message_key}, ${fields.duration_hours},
                  ${textArray(fields.restriction_scope)}::text[], ${fields.note_template},
                  ${fields.is_active}, ${context.actorKind === 'admin' ? context.adminId : null}::uuid)
          RETURNING ${MACRO_COLUMNS}`);
        await audit({
          action: MACRO_CREATE,
          targetType: 'admin_macros',
          targetId: made!.id,
          before: {},
          after: macroAudit(made!),
          plain: MACRO_PLAIN,
        });
        return made!;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw duplicateName();
      throw error;
    }
  },

  async update(context, id, expected, input: MacroPatchInput) {
    try {
      return await withAuditedAdminTx(database, context, async (tx, audit) => {
        const stored = await lockMacro(tx, id);
        if (stored.updated_at !== expected) {
          throw new ProblemError('precondition_failed', {
            detail: 'The macro changed since it was read.',
          });
        }
        const { reason: _reason, ...patch } = input;
        const fields = {
          ...stored,
          ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
        } as MacroRow & MacroFields;
        await checkMacro(tx, fields, stored);
        const [after] = await tx.execute<MacroRow>(sql`
          UPDATE admin_macros
             SET name = ${fields.name}, case_kinds = ${textArray(fields.case_kinds)}::case_kind_t[],
                 decision = ${fields.decision}::moderation_action_t,
                 reason_code = ${fields.reason_code},
                 member_message_key = ${fields.member_message_key},
                 duration_hours = ${fields.duration_hours},
                 restriction_scope = ${textArray(fields.restriction_scope)}::text[],
                 note_template = ${fields.note_template}, is_active = ${fields.is_active},
                 updated_at = clock_timestamp()
           WHERE id = ${id}::uuid
          RETURNING ${MACRO_COLUMNS}`);
        await audit({
          action: MACRO_UPDATE,
          targetType: 'admin_macros',
          targetId: id,
          before: macroAudit(stored),
          after: macroAudit(after!),
          plain: MACRO_PLAIN,
        });
        return after!;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw duplicateName();
      throw error;
    }
  },

  /** A macro a decision used stays for the ledger, switched off (`moderation_actions.macro_id`). */
  remove(context, id) {
    return withAuditedAdminTx(database, context, async (tx, audit) => {
      const stored = await lockMacro(tx, id);
      const [used] = await tx.execute<{ ok: boolean }>(sql`
        SELECT true AS ok FROM moderation_actions WHERE macro_id = ${id}::uuid LIMIT 1`);
      const outcome = used ? ('deactivated' as const) : ('deleted' as const);
      if (used) {
        await tx.execute(sql`
          UPDATE admin_macros SET is_active = false, updated_at = clock_timestamp()
           WHERE id = ${id}::uuid`);
      } else {
        await tx.execute(sql`DELETE FROM admin_macros WHERE id = ${id}::uuid`);
      }
      await audit({
        action: MACRO_DELETE,
        targetType: 'admin_macros',
        targetId: id,
        before: macroAudit(stored),
        after: { outcome },
        plain: [...MACRO_PLAIN, 'outcome'],
      });
      return outcome;
    });
  },
});
