import { APP_LOCALE_CODES } from '@1minitman/contracts';
import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import { CATALOGUES } from '../domain/definitions';
import { lockRow, valueOf } from './catalogue-repository';
import { queueLanguageSiteBuild } from './site-rebuild';

// The catalogue changes that need four eyes (MOD-02-API-07; GAP-MOD02-16 decision 7, TRX-130),
// registered with the MOD-01 approval engine: a language becoming or ceasing to be an app locale
// (`config.markets`, TRX-027), and a report reason's handling (`abuse_rules.manage`): its
// severity, SLA and the one-hour human rule, set when it is created and when they change.

type Row = Record<string, unknown>;
const languages = CATALOGUES.languages;
const reasons = CATALOGUES['report-reasons'];

const fieldError = (path: string, message: string) => ({
  code: 'validation' as const,
  details: { errors: [{ path, code: 'invalid_format', message }] },
});

const appLocaleChange = z.object({ is_app_locale: z.boolean() }).strict();
type AppLocaleChange = z.infer<typeof appLocaleChange>;

export const languageAppLocaleExecutor: ApprovalExecutor<AppLocaleChange> = {
  action: languages.approval!.action,
  permissionKey: languages.approval!.permission,
  targetType: 'language',
  parse: (change) => appLocaleChange.safeParse(change).data ?? null,
  async current(tx, code) {
    const row = code === null ? null : await lockRow(tx, languages, code);
    return row ? { is_app_locale: row.is_app_locale } : null;
  },
  async check(tx, code, change) {
    if (change.is_app_locale && !(APP_LOCALE_CODES as readonly string[]).includes(code ?? '')) {
      // Rule 22: only en, pcm and fr can be app locales.
      return fieldError('is_app_locale', 'Only en, pcm and fr can be app locales');
    }
    if (!change.is_app_locale && code === 'en') {
      // DEC-011: English is always offered.
      return { code: 'illegal_state', details: { detail: 'English is always an app locale' } };
    }
    const row = code === null ? null : await lockRow(tx, languages, code);
    if (change.is_app_locale && row && row.is_active !== true) {
      return { code: 'illegal_state', details: { detail: 'the language is not active' } };
    }
    return null;
  },
  async execute(tx, { targetId, change, requestedBy }) {
    const before = await lockRow(tx, languages, targetId!);
    await tx.execute(
      sql`UPDATE languages SET is_app_locale = ${change.is_app_locale} WHERE code = ${targetId}`,
    );
    const after = await lockRow(tx, languages, targetId!);
    // P-1176 (GAP-MOD15-36): an app language is on the website, so the approved change is built
    // into it, queued here as an approved site setting is (P-0853).
    await queueLanguageSiteBuild(tx, before, after!, requestedBy);
    return { before, after, plain: languages.columns };
  },
};

const handlingFields = {
  severity: z.number().int().min(1).max(5),
  sla_minutes: z.number().int().min(1).max(10080),
  human_within_1h: z.boolean(),
};
const handlingChange = z
  .object(handlingFields)
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0);
type HandlingChange = z.infer<typeof handlingChange>;

export const reportReasonUpdateExecutor: ApprovalExecutor<HandlingChange> = {
  action: reasons.approval!.action,
  permissionKey: reasons.approval!.permission,
  targetType: 'report_reason',
  parse: (change) => handlingChange.safeParse(change).data ?? null,
  async current(tx, key, change) {
    const row = key === null ? null : await lockRow(tx, reasons, key);
    if (!row) return null;
    return Object.fromEntries(Object.keys(change).map((field) => [field, row[field]]));
  },
  async execute(tx, { targetId, change }) {
    const before = await lockRow(tx, reasons, targetId!);
    const columns = Object.keys(change) as (keyof HandlingChange)[];
    await tx.execute(sql`
      UPDATE report_reasons
         SET ${sql.join(
           columns.map((c) => sql`${sql.identifier(c)} = ${valueOf(c, change[c])}`),
           sql`, `,
         )}
       WHERE key = ${targetId}`);
    const after = await lockRow(tx, reasons, targetId!);
    return { before, after, plain: reasons.columns };
  },
};

const createChange = z
  .object({
    key: z.string().regex(/^[a-z0-9_]{2,40}$/),
    label_key: z
      .string()
      .regex(/^[a-z0-9_.]+$/)
      .max(120),
    sort: z.number().int().min(0).max(32767),
    ...handlingFields,
  })
  .strict();
type CreateChange = z.infer<typeof createChange>;

const reasonExists = async (tx: Tx, key: string): Promise<boolean> =>
  ((await tx.execute(sql`SELECT 1 FROM report_reasons WHERE key = ${key}`)) as unknown as Row[])
    .length > 0;

export const reportReasonCreateExecutor: ApprovalExecutor<CreateChange> = {
  action: reasons.createApproval!.action,
  permissionKey: reasons.createApproval!.permission,
  targetType: 'report_reason',
  parse: (change) => createChange.safeParse(change).data ?? null,
  // A new row with no parent: nothing to compare; a key taken in between is refused by `check`.
  current: () => Promise.resolve({}),
  async check(tx, _target, change) {
    return (await reasonExists(tx, change.key))
      ? { code: 'duplicate', details: { detail: 'the key is already in use' } }
      : null;
  },
  async execute(tx, { change }) {
    const columns = reasons.createColumns;
    await tx.execute(sql`
      INSERT INTO report_reasons (${sql.join(
        columns.map((c) => sql.identifier(c)),
        sql`, `,
      )})
      VALUES (${sql.join(
        columns.map((c) => valueOf(c, change[c as keyof CreateChange])),
        sql`, `,
      )})`);
    const after = await lockRow(tx, reasons, change.key);
    // A reason's target is its key, as for an update: the request names it now (TRX-178).
    return { before: null, after, plain: reasons.columns, createdId: change.key };
  },
};

/** Registers the three executors with the MOD-01 engine; called once at start-up. */
export const registerCatalogueExecutors = (registry: ApprovalRegistry): void => {
  registry.register(languageAppLocaleExecutor);
  registry.register(reportReasonUpdateExecutor);
  registry.register(reportReasonCreateExecutor);
};
