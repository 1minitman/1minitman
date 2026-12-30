import type { Database } from '@1minitman/db';
import { i18nPublishes, i18nStrings } from '@1minitman/db/schema';
import { and, asc, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { withAuditedAdminTx } from '../../admin-access';
import type { StringRow, TranslationsRepository } from '../application/translations';

// Database side of the translations (MOD-02-API-08, TRX-129). Console reads and writes use the
// admin pool, each write audited in its own transaction (rule 37); the catalogue reads that
// members and the website make use the member pool.

const columns = {
  key: i18nStrings.key,
  locale: i18nStrings.locale,
  value: i18nStrings.value,
  description: i18nStrings.description,
  isIcu: i18nStrings.isIcu,
  status: i18nStrings.status,
  maxLength: i18nStrings.maxLength,
  updatedBy: i18nStrings.updatedBy,
  updatedAt: i18nStrings.updatedAt,
  reviewedBy: i18nStrings.reviewedBy,
  reviewedAt: i18nStrings.reviewedAt,
};

/** Catalogue text holds no personal data: every field is written to the audit log as it is. */
const PLAIN = [
  'key',
  'locale',
  'value',
  'description',
  'is_icu',
  'status',
  'max_length',
  'updated_by',
  'reviewed_by',
] as const;

const auditRecord = (row: StringRow) => ({
  key: row.key,
  locale: row.locale,
  value: row.value,
  description: row.description,
  is_icu: row.isIcu,
  status: row.status,
  max_length: row.maxLength,
  updated_by: row.updatedBy,
  reviewed_by: row.reviewedBy,
});

/** Rows per import statement. */
const IMPORT_BATCH = 500;

/** `sha256_hash` is 32 bytes in the database and lower-case hex everywhere else. */
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

const publishRecord = (row: { version: number; storageKey: string; sha256: Uint8Array }) => ({
  version: row.version,
  storageKey: row.storageKey,
  sha256: hex(row.sha256),
});

const one = <T>(rows: T[]): T => {
  const [row] = rows;
  if (!row) throw new Error('i18n_strings write returned no row');
  return row;
};

/** The most dropped key names one publish's audit row lists; the count is always exact. */
const AUDITED_DROPPED_KEYS = 100;

export const createTranslationsRepository = (databases: {
  admin: Database;
  member: Database;
}): TranslationsRepository => {
  const thisRow = (key: string, locale: string) =>
    and(eq(i18nStrings.key, key), eq(i18nStrings.locale, locale as StringRow['locale']));

  return {
    // A single read: no transaction, as the other console lists.
    list: async (filters, limit, after) => {
      const where: SQL[] = [];
      if (filters.key) where.push(eq(i18nStrings.key, filters.key));
      if (filters.keyPrefix) where.push(sql`starts_with(${i18nStrings.key}, ${filters.keyPrefix})`);
      if (filters.locale) where.push(eq(i18nStrings.locale, filters.locale));
      if (filters.status) where.push(eq(i18nStrings.status, filters.status));
      if (filters.missing) {
        where.push(eq(i18nStrings.locale, 'en'));
        where.push(sql`NOT EXISTS (
            SELECT 1 FROM i18n_strings other
             WHERE other.key = ${i18nStrings.key} AND other.locale = ${filters.missing})`);
      }
      if (after) {
        where.push(
          sql`(${i18nStrings.key}, ${i18nStrings.locale}::text) > (${after.key}, ${after.locale})`,
        );
      }
      return (await databases.admin.db
        .select(columns)
        .from(i18nStrings)
        .where(and(...where))
        .orderBy(asc(i18nStrings.key), asc(i18nStrings.locale))
        .limit(limit)) as StringRow[];
    },

    save: (context, adminId, input, check) =>
      withAuditedAdminTx(databases.admin, context, async (tx, audit) => {
        const [existing] = (await tx
          .select(columns)
          .from(i18nStrings)
          .where(thisRow(input.key, input.locale))
          .for('update')) as StringRow[];
        const isIcu = input.isIcu ?? existing?.isIcu ?? true;
        const maxLength =
          input.maxLength !== undefined ? input.maxLength : (existing?.maxLength ?? null);
        const description =
          input.description !== undefined ? input.description : (existing?.description ?? null);
        check({ value: input.value, isIcu, maxLength }, existing ?? null);
        const values = {
          value: input.value,
          description,
          isIcu,
          maxLength,
          status: 'draft' as const,
          updatedBy: adminId,
          reviewedBy: null,
          reviewedAt: null,
        };
        const row = one(
          (await tx
            .insert(i18nStrings)
            .values({ key: input.key, locale: input.locale, ...values })
            .onConflictDoUpdate({ target: [i18nStrings.key, i18nStrings.locale], set: values })
            .returning(columns)) as StringRow[],
        );
        await audit({
          action: 'i18n.update',
          targetType: 'i18n_string',
          targetId: `${row.key}:${row.locale}`,
          before: existing ? auditRecord(existing) : null,
          after: auditRecord(row),
          plain: PLAIN,
        });
        return row;
      }),

    review: (context, adminId, key, locale, check) =>
      withAuditedAdminTx(databases.admin, context, async (tx, audit) => {
        const [existing] = (await tx
          .select(columns)
          .from(i18nStrings)
          .where(thisRow(key, locale))
          .for('update')) as StringRow[];
        // Nothing changed and nothing to record: the audited transaction needs a row, so a
        // missing string ends it with a marker the caller turns into `null`.
        if (!existing) throw new MissingString();
        check(existing);
        const row = one(
          (await tx
            .update(i18nStrings)
            .set({ status: 'reviewed', reviewedBy: adminId, reviewedAt: sql`now()` })
            .where(thisRow(key, locale))
            .returning(columns)) as StringRow[],
        );
        await audit({
          action: 'i18n.review',
          targetType: 'i18n_string',
          targetId: `${row.key}:${row.locale}`,
          before: auditRecord(existing),
          after: auditRecord(row),
          plain: PLAIN,
        });
        return row;
      }).catch((error: unknown) => {
        if (error instanceof MissingString) return null;
        throw error;
      }),

    publish: (context, adminId, locale, plan) =>
      withAuditedAdminTx(databases.admin, context, async (tx, audit) => {
        // One publish per locale at a time: the next version is read and written under this lock.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`i18n.publish:${locale}`}, 0))`,
        );
        const [previous] = await tx
          .select({
            version: i18nPublishes.version,
            storageKey: i18nPublishes.storageKey,
            sha256: i18nPublishes.sha256,
          })
          .from(i18nPublishes)
          .where(eq(i18nPublishes.locale, locale))
          .orderBy(desc(i18nPublishes.version))
          .limit(1);
        const rows = await tx
          .select({ key: i18nStrings.key, value: i18nStrings.value, status: i18nStrings.status })
          .from(i18nStrings)
          .where(
            and(
              eq(i18nStrings.locale, locale),
              inArray(i18nStrings.status, ['reviewed', 'published']),
            ),
          )
          .for('update');
        // Every key the locale still has, whatever its status: a previous key with none was
        // retired and leaves the snapshot (P-1095, TRX-869).
        const existing = await tx
          .select({ key: i18nStrings.key })
          .from(i18nStrings)
          .where(eq(i18nStrings.locale, locale));
        const result = await plan(
          previous ? publishRecord(previous) : null,
          rows,
          new Set(existing.map((row) => row.key)),
        );
        const [recorded] = await tx
          .insert(i18nPublishes)
          .values({
            locale,
            version: result.version,
            stringsCount: result.stringsCount,
            storageKey: result.storageKey,
            sha256: Buffer.from(result.sha256, 'hex'),
            publishedBy: adminId,
          })
          .returning({ id: i18nPublishes.id, publishedAt: i18nPublishes.publishedAt });
        if (!recorded) throw new Error('i18n_publishes insert returned no row');
        await tx
          .update(i18nStrings)
          .set({ status: 'published' })
          .where(and(eq(i18nStrings.locale, locale), eq(i18nStrings.status, 'reviewed')));
        await audit({
          action: 'i18n.publish',
          targetType: 'i18n_publish',
          targetId: recorded.id,
          after: {
            locale,
            version: result.version,
            strings_count: result.stringsCount,
            changed: result.changed,
            sha256: result.sha256,
            storage_key: result.storageKey,
            // P-1095: what left the catalogue, and the override when more than 50 did.
            dropped: result.dropped.length,
            dropped_keys: result.dropped.slice(0, AUDITED_DROPPED_KEYS),
            ...(result.massDropAllowed ? { mass_drop_allowed: true } : {}),
          },
          plain: [
            'locale',
            'version',
            'strings_count',
            'changed',
            'sha256',
            'storage_key',
            'dropped',
            'dropped_keys',
            'mass_drop_allowed',
          ],
        });
        return { ...result, publishedAt: recorded.publishedAt };
      }),

    importStrings: (context, locale, rows) =>
      withAuditedAdminTx(databases.admin, context, async (tx, audit) => {
        let inserted = 0;
        // Batches keep each statement well under the 65,535 bind parameters of the protocol.
        for (let start = 0; start < rows.length; start += IMPORT_BATCH) {
          const batch = rows.slice(start, start + IMPORT_BATCH);
          const written = await tx
            .insert(i18nStrings)
            .values(batch.map((row) => ({ ...row, locale })))
            .onConflictDoNothing({ target: [i18nStrings.key, i18nStrings.locale] })
            .returning({ key: i18nStrings.key });
          inserted += written.length;
        }
        await audit({
          action: 'i18n.import',
          targetType: 'i18n_string',
          targetId: locale,
          after: { locale, offered: rows.length, inserted },
          plain: ['locale', 'offered', 'inserted'],
        });
        return inserted;
      }),

    publishInputs: async (locale) => {
      const db = databases.admin.db;
      const [previous] = await db
        .select({
          version: i18nPublishes.version,
          storageKey: i18nPublishes.storageKey,
          sha256: i18nPublishes.sha256,
        })
        .from(i18nPublishes)
        .where(eq(i18nPublishes.locale, locale))
        .orderBy(desc(i18nPublishes.version))
        .limit(1);
      const rows = await db
        .select({ key: i18nStrings.key, value: i18nStrings.value, status: i18nStrings.status })
        .from(i18nStrings)
        .where(
          and(
            eq(i18nStrings.locale, locale),
            inArray(i18nStrings.status, ['reviewed', 'published']),
          ),
        );
      const existing = await db
        .select({ key: i18nStrings.key })
        .from(i18nStrings)
        .where(eq(i18nStrings.locale, locale));
      return {
        previous: previous ? publishRecord(previous) : null,
        rows,
        existingKeys: new Set(existing.map((row) => row.key)),
      };
    },

    latestPublish: async (locale) => {
      const [row] = await databases.member.db
        .select({
          version: i18nPublishes.version,
          storageKey: i18nPublishes.storageKey,
          sha256: i18nPublishes.sha256,
        })
        .from(i18nPublishes)
        .where(eq(i18nPublishes.locale, locale))
        .orderBy(desc(i18nPublishes.version))
        .limit(1);
      return row ? publishRecord(row) : null;
    },

    publishedStrings: async (locale) => {
      const rows = await databases.member.db
        .select({ key: i18nStrings.key, value: i18nStrings.value })
        .from(i18nStrings)
        .where(and(eq(i18nStrings.locale, locale), eq(i18nStrings.status, 'published')));
      return Object.fromEntries(rows.map((row) => [row.key, row.value]));
    },
  };
};

/** Ends a review transaction that found no row; never leaves the repository. */
class MissingString extends Error {}
