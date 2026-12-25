import { detectThresholdsProblem, dmSpamWeightsProblem } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import {
  ADMIN_RULE46_KEYS,
  adminRuleProblem,
  registrySpec,
  remoteValueProblem,
  urlValueProblem,
} from '../domain/config-admin';
import { withConfigNews, type ConfigNews } from './config-news';
import { parseFlagRules } from '../domain/flags';

// The admin config changes that need a second admin (MOD-02-API-05; rules 5–7; GAP-MOD02-18,
// TRX-133), registered with the MOD-01 engine. The approval's target is the row's table and key,
// as the production trigger `enforce_config_approval` looks it up (rule 5): the executor writes
// the approval id into the row, and the trigger accepts it only for that permission, table and
// key. Maintenance windows have no trigger: the API alone holds the rule (TRX-028).

type Row = Record<string, unknown>;
const KEY = /^[a-z0-9_.]{2,80}$/;
const fieldError = (path: string, message: string) => ({
  code: 'validation' as const,
  details: { errors: [{ path, code: 'invalid_format', message }] },
});
const rows = async (tx: Tx, query: ReturnType<typeof sql>) =>
  (await tx.execute(query)) as unknown as Row[];

// ---- Flags -----------------------------------------------------------------------------------

const rulesField = z.unknown().refine((value) => parseFlagRules(value) !== null);
const flagCreate = z
  .object({
    key: z.string().regex(KEY),
    description: z.string().min(1).max(500),
    enabled: z.boolean(),
    rollout_percent: z.number().int().min(0).max(100),
    rules: rulesField,
    is_kill_switch: z.boolean(),
  })
  .strict();
type FlagCreate = z.infer<typeof flagCreate>;

export const flagCreateExecutor: ApprovalExecutor<FlagCreate> = {
  action: 'config.flag.create',
  permissionKey: 'config.flags',
  targetType: 'feature_flags',
  parse: (change) => flagCreate.safeParse(change).data ?? null,
  // A new row: nothing to compare. The key is the target, as the trigger needs it.
  current: () => Promise.resolve({}),
  async check(tx, key) {
    const [taken] = await rows(tx, sql`SELECT 1 FROM feature_flags WHERE key = ${key}`);
    return taken ? { code: 'duplicate', details: { detail: 'a flag has this key' } } : null;
  },
  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    await tx.execute(sql`
      INSERT INTO feature_flags (key, description, enabled, rollout_percent, rules, is_kill_switch,
                                 approval_id, updated_by)
      VALUES (${targetId}, ${change.description}, ${change.enabled}, ${change.rollout_percent},
              ${JSON.stringify(change.rules)}::jsonb, ${change.is_kill_switch},
              ${approvalId}::uuid, ${requestedBy}::uuid)`);
    const { key: _key, ...after } = change;
    return {
      before: null,
      after,
      plain: ['description', 'enabled', 'rollout_percent', 'rules', 'is_kill_switch'],
    };
  },
};

const flagUpdate = z
  .object({
    description: z.string().min(1).max(500),
    enabled: z.boolean(),
    rollout_percent: z.number().int().min(0).max(100),
    rules: rulesField,
  })
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0);
type FlagUpdate = z.infer<typeof flagUpdate>;
const FLAG_FIELDS = ['description', 'enabled', 'rollout_percent', 'rules'] as const;

const lockFlag = async (tx: Tx, key: string | null) =>
  key === null
    ? undefined
    : (
        await rows(
          tx,
          sql`SELECT description, enabled, rollout_percent, rules FROM feature_flags
               WHERE key = ${key} FOR UPDATE`,
        )
      )[0];

export const flagUpdateExecutor: ApprovalExecutor<FlagUpdate> = {
  action: 'config.flag.update',
  permissionKey: 'config.flags',
  targetType: 'feature_flags',
  parse: (change) => flagUpdate.safeParse(change).data ?? null,
  async current(tx, key, change) {
    const row = await lockFlag(tx, key);
    if (!row) return null;
    return Object.fromEntries(Object.keys(change).map((field) => [field, row[field]]));
  },
  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    const before = await lockFlag(tx, targetId);
    const set = FLAG_FIELDS.filter((field) => change[field] !== undefined).map((field) =>
      field === 'rules'
        ? sql`rules = ${JSON.stringify(change.rules)}::jsonb`
        : sql`${sql.identifier(field)} = ${change[field] as string | number | boolean}`,
    );
    await tx.execute(sql`
      UPDATE feature_flags
         SET ${sql.join(set, sql`, `)}, approval_id = ${approvalId}::uuid,
             updated_by = ${requestedBy}::uuid
       WHERE key = ${targetId}`);
    const fields = Object.keys(change);
    return {
      before: Object.fromEntries(fields.map((field) => [field, before?.[field]])),
      after: change,
      plain: fields,
    };
  },
};

// ---- Remote config ---------------------------------------------------------------------------

const remoteUpdate = z.object({ value: z.unknown() }).strict();
type RemoteUpdate = { value: unknown };

/** MOD-01 rule 46's idle pair: a write to either is checked against the other. */
const IDLE_PAIR = ['admin.session_idle_minutes', 'admin.session_idle_warning_minutes'] as const;
const isIdleKey = (key: string | null) => (IDLE_PAIR as readonly (string | null)[]).includes(key);

/**
 * Locks the row for the write. For either idle key, both rows are locked first, in key order, so
 * two writes in flight (warning up, timeout down) run one after the other and the second is
 * checked against what the first wrote; the same order everywhere means they cannot deadlock.
 */
const lockRemote = async (tx: Tx, key: string | null) => {
  if (key === null) return undefined;
  if (isIdleKey(key)) {
    await tx.execute(sql`SELECT key FROM remote_config
                          WHERE key IN (${IDLE_PAIR[0]}, ${IDLE_PAIR[1]})
                          ORDER BY key FOR UPDATE`);
  }
  return (
    await rows(
      tx,
      sql`SELECT value, value_type, min_value::float8 AS min_value,
                 max_value::float8 AS max_value, permission_key, version
            FROM remote_config WHERE key = ${key} FOR UPDATE`,
    )
  )[0];
};

/**
 * The facts MOD-01 rule 46 compares an `admin.*` value with, read in the write's transaction
 * after `lockRemote` (the idle pair is locked by then). The role rows are held with KEY SHARE,
 * so a role named in the list cannot be deleted before the write commits.
 */
const adminRuleFacts = async (tx: Tx, key: string) => {
  const roles =
    key === 'admin.trusted_device_required_roles'
      ? await rows(tx, sql`SELECT key FROM admin_roles FOR KEY SHARE`)
      : [];
  const idle = isIdleKey(key)
    ? await rows(
        tx,
        sql`SELECT key, value FROM remote_config WHERE key IN (${IDLE_PAIR[0]}, ${IDLE_PAIR[1]})`,
      )
    : [];
  const valueOf = (name: string) => idle.find((row) => row.key === name)?.value;
  return {
    roleKeys: new Set(roles.map((row) => String(row.key))),
    idleMinutes: valueOf(IDLE_PAIR[0]),
    idleWarningMinutes: valueOf(IDLE_PAIR[1]),
  };
};

/**
 * Keys the generic route never writes: each has its own route, executor and validator. The
 * sanctions ladder is changed only through `PUT /admin/v1/sanctions/ladder` (MOD-09-API-08,
 * P-0494; rule 27 and its version), never as a bare JSON value. GAP-MOD02-144: other JSON keys
 * with their own schema may need the same, through a per-key validator registry.
 */
export const OWN_ROUTE_REMOTE_KEYS: Readonly<Record<string, string>> = {
  'safety.sanctions_ladder': 'Change the ladder through PUT /admin/v1/sanctions/ladder',
};

/** The remote-config permissions that have an executor; a row naming another one is refused. */
export const REMOTE_CONFIG_PERMISSIONS = ['config.remote', 'sanctions.manage'] as const;

/** `config.remote.update`, or `config.remote.update.<permission>` for a row's own key (rule 6). */
export const remoteUpdateAction = (permissionKey: string): string =>
  permissionKey === 'config.remote'
    ? 'config.remote.update'
    : `config.remote.update.${permissionKey.replace(/\./g, '_')}`;

/** One executor per permission a row can name (rule 6): the approval is asked under it. */
export const remoteUpdateExecutor = (permissionKey: string): ApprovalExecutor<RemoteUpdate> => ({
  action: remoteUpdateAction(permissionKey),
  permissionKey,
  targetType: 'remote_config',
  parse: (change) => {
    const parsed = remoteUpdate.safeParse(change);
    return parsed.success && 'value' in (change as object) ? { value: parsed.data.value } : null;
  },
  async current(tx, key) {
    const row = await lockRemote(tx, key);
    return row ? { value: row.value } : null;
  },
  async check(tx, key, change) {
    const ownRoute = OWN_ROUTE_REMOTE_KEYS[key ?? ''];
    if (ownRoute) return { code: 'illegal_state', details: { detail: ownRoute } };
    const row = await lockRemote(tx, key);
    if (!row) return null;
    // Rule 6: the row's own key decides; a row whose key changed since needs a new request.
    if (row.permission_key !== permissionKey) {
      return {
        code: 'illegal_state',
        details: { detail: `the key is now governed by ${String(row.permission_key)}` },
      };
    }
    const problem =
      remoteValueProblem(row as never, change.value) ??
      // MOD-17 (P-0846): a detection threshold has its exact shape, checked again when approved.
      detectThresholdsProblem(key ?? '', change.value) ??
      // P-1002 (TRX-778): the Direct Spec spam numbers have their exact shape.
      dmSpamWeightsProblem(key ?? '', change.value) ??
      // P-0902 (TRX-677): a `*_url` key holds an https URL, checked again when approved.
      urlValueProblem(key ?? '', change.value, registrySpec(key ?? '')) ??
      // MOD-01 rule 46, checked when asked and again when approved: the other idle key or the
      // roles may have changed in between.
      ((ADMIN_RULE46_KEYS as readonly string[]).includes(key ?? '')
        ? adminRuleProblem(key ?? '', change.value, await adminRuleFacts(tx, key ?? ''))
        : null);
    return problem ? fieldError('value', problem) : null;
  },
  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    // A request filed before the key had its own route must not write it either.
    const ownRoute = OWN_ROUTE_REMOTE_KEYS[targetId ?? ''];
    if (ownRoute) throw new ProblemError('illegal_state', { detail: ownRoute });
    const before = await lockRemote(tx, targetId);
    await tx.execute(sql`
      UPDATE remote_config
         SET value = ${JSON.stringify(change.value)}::jsonb, version = version + 1,
             approval_id = ${approvalId}::uuid, updated_by = ${requestedBy}::uuid
       WHERE key = ${targetId}`);
    return {
      before: { value: before?.value, version: before?.version },
      after: { value: change.value, version: Number(before?.version ?? 0) + 1 },
      plain: ['value', 'version'],
    };
  },
});

// ---- Maintenance -----------------------------------------------------------------------------

const windowCreate = z
  .object({
    kind: z.enum(['required_update', 'recommended_update', 'maintenance', 'offline_banner']),
    platforms: z
      .array(z.enum(['ios', 'android', 'web']))
      .min(1)
      .max(3),
    starts_at: z.iso.datetime({ offset: true }),
    ends_at: z.iso.datetime({ offset: true }).optional(),
    message_key: z
      .string()
      .regex(/^[a-z0-9_.]+$/)
      .max(120),
    status_page_url: z.url().max(500).optional(),
    read_only: z.boolean(),
  })
  .strict();
type WindowCreate = z.infer<typeof windowCreate>;

export const maintenanceStartExecutor: ApprovalExecutor<WindowCreate> = {
  action: 'config.maintenance.start',
  permissionKey: 'config.maintenance',
  targetType: 'maintenance_windows',
  parse: (change) => windowCreate.safeParse(change).data ?? null,
  current: () => Promise.resolve({}),
  // Checked when asked and again when approved: a window that would already be over is refused.
  check(_tx, _target, change) {
    if (change.ends_at && Date.parse(change.ends_at) <= Date.now()) {
      return Promise.resolve(fieldError('ends_at', 'The window would already be over'));
    }
    if (change.ends_at && Date.parse(change.ends_at) <= Date.parse(change.starts_at)) {
      return Promise.resolve(fieldError('ends_at', 'ends_at must be after starts_at'));
    }
    return Promise.resolve(null);
  },
  async execute(tx, { approvalId, change, requestedBy }) {
    const [created] = await rows(
      tx,
      sql`
      INSERT INTO maintenance_windows (kind, platforms, starts_at, ends_at, message_key,
                                       status_page_url, read_only, approval_id, created_by)
      VALUES (${change.kind}::maintenance_kind_t,
              ${`{${change.platforms.join(',')}}`}::platform_t[],
              ${change.starts_at}::timestamptz, ${change.ends_at ?? null}::timestamptz,
              ${change.message_key}, ${change.status_page_url ?? null}, ${change.read_only},
              ${approvalId}::uuid, ${requestedBy}::uuid)
      RETURNING id`,
    );
    return {
      before: null,
      after: { id: created?.id, ...change },
      // The request named no window: it names the one made (TRX-178).
      ...(created ? { createdId: String(created.id) } : {}),
      plain: [
        'id',
        'kind',
        'platforms',
        'starts_at',
        'ends_at',
        'message_key',
        'status_page_url',
        'read_only',
      ],
    };
  },
};

/** Registers the config executors with the MOD-01 engine; called once at start-up. */
/**
 * With `news`, each approved flag and remote-config change also tells the super admins
 * (GAP-MOD02-34): a bell row in the change, `config.changed` after commit. Maintenance does not.
 */
export const registerConfigExecutors = (registry: ApprovalRegistry, news?: ConfigNews): void => {
  registry.register(withConfigNews(flagCreateExecutor, 'flag', news));
  registry.register(withConfigNews(flagUpdateExecutor, 'flag', news));
  for (const permission of REMOTE_CONFIG_PERMISSIONS) {
    registry.register(withConfigNews(remoteUpdateExecutor(permission), 'remote_config', news));
  }
  registry.register(maintenanceStartExecutor);
};
