import type { Tx } from '@1minitman/db';
import { z } from '@hono/zod-openapi';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import { billingExportExecutor } from './billing-exports';

// A21 changes through MOD-01's approval engine (MOD-10-API-10c, P-0528; [ADM A21]; TRX-311;
// coordinator rulings D2–D4, 14 Dec 2026). `plans.manage` asks with a reason and re-authenticates;
// a second holder approves; the executor writes once. Each is idempotent on its approval (0187).
//
// - A price version never carries a store product id an admin typed: the new version copies the
//   current one's, so a `TBD:` placeholder stays a placeholder and the plans routes keep hiding it
//   (P-0506; GAP-MOD10-91). Store product ids are the owner's, set by migration.
// - The matrix refuses the cells the plan keeps read-only, owned by remote config (GAP-MOD10-92).

const rows = async (tx: Tx, query: SQL) =>
  (await tx.execute(query)) as unknown as Record<string, unknown>[];

export const PRICE_CREATE_ACTION = 'billing.price.create';
export const PRICE_CLOSE_ACTION = 'billing.price.close';
export const MATRIX_UPDATE_ACTION = 'billing.matrix.update';

/**
 * The matrix cells A21 shows read-only [ADM A21] (plan §3.4: "Daily caps and Spotlight cells are
 * read-only there and owned by remote config"): the daily spec cap (`daily_spec_cap()` reads
 * `discovery.daily_cap.*`) and the two Spotlight cells.
 */
export const READ_ONLY_MATRIX_KEYS = [
  'discovery.specs_per_day',
  'spotlight.turns_per_week',
  'spotlight.priority',
] as const;

const PROVIDERS = ['app_store', 'google_play', 'flutterwave'] as const;

export const priceCreateChange = z.object({
  product: z.string().regex(/^[a-z_]+$/),
  provider: z.enum(PROVIDERS),
  amount_usd_cents: z.number().int().positive(),
  trial_days: z.number().int().min(0).max(30),
});
export type PriceCreate = z.infer<typeof priceCreateChange>;

export const matrixChange = z.object({
  changes: z
    .array(
      z.object({
        role: z.enum(['BASIC', 'PENDING_REVIEW', 'ACTIVE', 'CLASSIC', 'SUPER']),
        key: z.string().regex(/^[a-z_]+\.[a-z_]+$/),
        /** `null` is "unlimited" for an `int_or_unlimited` cell. */
        value: z.union([z.boolean(), z.number().int().min(0), z.null()]),
      }),
    )
    .min(1)
    .max(200),
});
export type MatrixChange = z.infer<typeof matrixChange>;

/** `product/provider`: the price set a new version replaces. */
export const priceTarget = (change: Pick<PriceCreate, 'product' | 'provider'>) =>
  `${change.product}/${change.provider}`;

const lockOpenPrice = async (tx: Tx, product: string, provider: string) => {
  const [found] = await rows(
    tx,
    sql`SELECT p.id::text AS id, p.version, p.amount_usd_cents, p.trial_days
          FROM prices p JOIN products pr ON pr.id = p.product_id
         WHERE pr.code = ${product} AND p.provider = ${provider}::payment_provider_t
           AND p.valid_to IS NULL
         ORDER BY p.version DESC LIMIT 1
           FOR UPDATE OF p`,
  );
  return found ?? null;
};

export const priceCreateExecutor: ApprovalExecutor<PriceCreate> = {
  action: PRICE_CREATE_ACTION,
  permissionKey: 'plans.manage',
  targetType: 'prices',
  parse: (change) => priceCreateChange.safeParse(change).data ?? null,
  async current(tx, _targetId, change) {
    const [product] = await rows(tx, sql`SELECT 1 FROM products WHERE code = ${change.product}`);
    if (!product) return null;
    const open = await lockOpenPrice(tx, change.product, change.provider);
    return open
      ? {
          open_version: Number(open.version),
          amount_usd_cents: Number(open.amount_usd_cents),
          trial_days: Number(open.trial_days),
        }
      : { open_version: null };
  },
  async check(tx, _targetId, change) {
    const [product] = await rows(
      tx,
      sql`SELECT kind::text AS kind, plan_code::text AS plan FROM products WHERE code = ${change.product}`,
    );
    if (!product) return { code: 'validation', details: { detail: 'no such product' } };
    const [any] = await rows(
      tx,
      sql`SELECT 1 FROM prices p JOIN products pr ON pr.id = p.product_id
           WHERE pr.code = ${change.product} AND p.provider = ${change.provider}::payment_provider_t
           LIMIT 1`,
    );
    if (!any) {
      return {
        code: 'validation',
        details: { detail: 'this product has no price on this provider to version' },
      };
    }
    // Rule 12: a trial is Premium's only.
    if (change.trial_days > 0 && product.plan !== 'premium') {
      return { code: 'validation', details: { detail: 'only Premium has a trial (rule 12)' } };
    }
    return null;
  },
  async execute(tx, { approvalId, change }) {
    const [done] = await rows(
      tx,
      sql`SELECT version FROM prices WHERE approval_id = ${approvalId}::uuid`,
    );
    if (done) {
      return { before: null, after: { version: Number(done.version) }, plain: ['version'] };
    }
    const [latest] = await rows(
      tx,
      sql`SELECT p.id::text AS id, p.product_id, p.version, p.provider_product_id,
                 p.interval::text AS interval, p.valid_to IS NULL AS open, p.amount_usd_cents,
                 p.trial_days
            FROM prices p JOIN products pr ON pr.id = p.product_id
           WHERE pr.code = ${change.product} AND p.provider = ${change.provider}::payment_provider_t
           ORDER BY p.version DESC LIMIT 1
             FOR UPDATE OF p`,
    );
    if (!latest) throw new ProblemError('not_found');
    if (latest.open) {
      await tx.execute(sql`
        UPDATE prices SET valid_to = now(), is_active = false WHERE id = ${latest.id as string}::uuid`);
    }
    const version = Number(latest.version) + 1;
    await tx.execute(sql`
      INSERT INTO prices (product_id, version, provider, provider_product_id, amount_usd_cents,
                          interval, trial_days, approval_id)
      VALUES (${latest.product_id as number}, ${version}, ${change.provider}::payment_provider_t,
              ${latest.provider_product_id as string}, ${change.amount_usd_cents},
              ${latest.interval as string}::billing_interval_t, ${change.trial_days},
              ${approvalId}::uuid)`);
    return {
      before: latest.open
        ? {
            version: Number(latest.version),
            amount_usd_cents: Number(latest.amount_usd_cents),
            trial_days: Number(latest.trial_days),
          }
        : null,
      after: { version, amount_usd_cents: change.amount_usd_cents, trial_days: change.trial_days },
      plain: ['version', 'amount_usd_cents', 'trial_days'],
    };
  },
};

export const priceCloseExecutor: ApprovalExecutor<Record<string, never>> = {
  action: PRICE_CLOSE_ACTION,
  permissionKey: 'plans.manage',
  targetType: 'prices',
  parse: (change) =>
    change && typeof change === 'object' && Object.keys(change).length === 0
      ? ({} as Record<string, never>)
      : null,
  async current(tx, targetId) {
    const [row] = await rows(
      tx,
      sql`SELECT valid_to IS NULL AS open FROM prices WHERE id = ${targetId}::uuid FOR UPDATE`,
    );
    return row ? { open: Boolean(row.open) } : null;
  },
  async check(tx, targetId) {
    const [row] = await rows(tx, sql`SELECT valid_to FROM prices WHERE id = ${targetId}::uuid`);
    if (row && row.valid_to !== null) {
      return { code: 'illegal_state', details: { detail: 'this price version is already closed' } };
    }
    return null;
  },
  async execute(tx, { targetId }) {
    await tx.execute(sql`
      UPDATE prices SET valid_to = now(), is_active = false
       WHERE id = ${targetId}::uuid AND valid_to IS NULL`);
    return { before: { open: true }, after: { open: false }, plain: ['open'] };
  },
};

const cellOf = (role: string, key: string) => `${role}/${key}`;

/** The cells a change refuses: unknown keys, read-only keys, values of the wrong type. */
const refusedCells = async (tx: Tx, change: MatrixChange) => {
  const keys = [...new Set(change.changes.map((c) => c.key))];
  const known = new Map(
    (
      await rows(
        tx,
        sql`SELECT key, value_type FROM entitlements
             WHERE key IN (${sql.join(
               keys.map((k) => sql`${k}`),
               sql`, `,
             )})`,
      )
    ).map((r) => [r.key as string, r.value_type as string]),
  );
  const readOnly: string[] = [];
  const unknown: string[] = [];
  const wrongType: string[] = [];
  for (const c of change.changes) {
    if ((READ_ONLY_MATRIX_KEYS as readonly string[]).includes(c.key)) readOnly.push(c.key);
    const type = known.get(c.key);
    if (!type) unknown.push(c.key);
    else if (
      (type === 'bool' && typeof c.value !== 'boolean') ||
      (type === 'int' && typeof c.value !== 'number') ||
      (type === 'int_or_unlimited' && typeof c.value === 'boolean')
    ) {
      wrongType.push(cellOf(c.role, c.key));
    }
  }
  const unique = (list: string[]) => [...new Set(list)].sort();
  return { readOnly: unique(readOnly), unknown: unique(unknown), wrongType: unique(wrongType) };
};

// One `last_approval_id` is enough: the engine never runs an executed approval again (it decides
// only pending or failed ones), a failed execution leaves nothing (its savepoint rolls back the
// claim too), and a retry after another approval changed the same cells is refused
// (`approval_target_changed`).
export const matrixUpdateExecutor: ApprovalExecutor<MatrixChange> = {
  action: MATRIX_UPDATE_ACTION,
  permissionKey: 'plans.manage',
  targetType: 'role_entitlements',
  parse: (change) => matrixChange.safeParse(change).data ?? null,
  async current(tx, _targetId, change) {
    const now: Record<string, unknown> = {};
    for (const c of change.changes) {
      const [row] = await rows(
        tx,
        sql`SELECT value FROM role_entitlements
             WHERE role = ${c.role}::member_role_t AND entitlement_key = ${c.key} FOR UPDATE`,
      );
      now[cellOf(c.role, c.key)] = row ? row.value : null;
    }
    return now;
  },
  async check(tx, _targetId, change) {
    const refused = await refusedCells(tx, change);
    if (refused.readOnly.length > 0) {
      return {
        code: 'validation',
        details: {
          detail:
            'Daily caps and Spotlight cells are read-only here: they are owned by remote config.',
          read_only_keys: refused.readOnly,
        },
      };
    }
    if (refused.unknown.length > 0 || refused.wrongType.length > 0) {
      return {
        code: 'validation',
        details: { unknown_keys: refused.unknown, wrong_type_cells: refused.wrongType },
      };
    }
    return null;
  },
  async execute(tx, { approvalId, change }) {
    const [claimed] = await rows(
      tx,
      sql`SELECT claim_matrix_approval(${approvalId}::uuid) AS fresh`,
    );
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    if (!claimed?.fresh) return { before, after, plain: [] };
    for (const c of change.changes) {
      const [old] = await rows(
        tx,
        sql`SELECT value FROM role_entitlements
             WHERE role = ${c.role}::member_role_t AND entitlement_key = ${c.key}`,
      );
      before[cellOf(c.role, c.key)] = old ? old.value : null;
      after[cellOf(c.role, c.key)] = c.value;
      await tx.execute(sql`
        INSERT INTO role_entitlements (role, entitlement_key, value)
        VALUES (${c.role}::member_role_t, ${c.key}, ${JSON.stringify(c.value)}::jsonb)
        ON CONFLICT (role, entitlement_key) DO UPDATE SET value = EXCLUDED.value`);
    }
    return { before, after, plain: Object.keys(after) };
  },
};

/** Registers the three A21 executors and A19's export (P-0529) with the approval engine. */
export const registerBillingChangeExecutors = (registry: ApprovalRegistry) => {
  registry.register(priceCreateExecutor);
  registry.register(priceCloseExecutor);
  registry.register(matrixUpdateExecutor);
  registry.register(billingExportExecutor);
};
