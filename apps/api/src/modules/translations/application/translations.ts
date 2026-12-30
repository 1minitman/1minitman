import type { FieldCode } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import type { AuditContext } from '../../admin-access';
import {
  catalogueETag,
  MAX_DROPPED_KEYS,
  nextCatalogue,
  serializeCatalogue,
  sha256Hex,
  snapshotKey,
  type CatalogueRow,
  type Strings,
} from '../domain/catalogue';
import { importPlan } from '../domain/bundle';
import { valueProblem, type ValueProblem } from '../domain/messages';

// Translations (MOD-02-API-08, [ADM A25], plan rules 19–22; TRX-036, TRX-082, TRX-129). Rows of
// `i18n_strings` are the working copy; a publish turns the reviewed ones into the next snapshot,
// which is what members and the website read.

export type Locale = 'en' | 'pcm' | 'fr';
export const LOCALES: readonly Locale[] = ['en', 'pcm', 'fr'];
export type I18nStatus = CatalogueRow['status'];

export interface StringRow {
  key: string;
  locale: Locale;
  value: string;
  description: string | null;
  isIcu: boolean;
  status: I18nStatus;
  maxLength: number | null;
  updatedBy: string | null;
  updatedAt: Date;
  reviewedBy: string | null;
  reviewedAt: Date | null;
}

export interface StringFilters {
  /** One key exactly. */
  key?: string;
  keyPrefix?: string;
  locale?: Locale;
  status?: I18nStatus;
  /** English rows whose key has no row in this locale. */
  missing?: Exclude<Locale, 'en'>;
}

/** The position after which a page starts: rows are ordered by key, then locale. */
export interface StringPosition {
  key: string;
  locale: Locale;
}

export interface SaveInput {
  key: string;
  locale: Locale;
  value: string;
  description?: string | null;
  maxLength?: number | null;
  isIcu?: boolean;
}

/**
 * Where publish snapshots live (TRX-082: a file in R2). The adapters are in infrastructure: a
 * directory until the owner creates the bucket (TRX-129), memory in tests.
 */
export interface SnapshotStore {
  /**
   * Whether files outlive the process and every deploy. A publish needs it: a lost snapshot is a
   * 503 for every client until the next publish (GAP-MOD02-17).
   */
  readonly durable: boolean;
  /** Writes the file once; a key is never written twice with other bytes. */
  put(key: string, body: string): Promise<void>;
  /** The file, or null when there is none. */
  get(key: string): Promise<string | null>;
}

export interface PublishRecord {
  version: number;
  storageKey: string;
  sha256: string;
}

export interface PublishPlan {
  version: number;
  storageKey: string;
  sha256: string;
  stringsCount: number;
  changed: number;
  /** Keys with no row left that this publish removed (P-1095), in key order. */
  dropped: string[];
  /** Whether more than MAX_DROPPED_KEYS were dropped under `allow_mass_drop` (P-1095). */
  massDropAllowed: boolean;
}

export interface TranslationsRepository {
  /** Up to `limit` rows after `after`, in key then locale order. */
  list(filters: StringFilters, limit: number, after?: StringPosition): Promise<StringRow[]>;
  /**
   * In one audited transaction: locks the row (or its absence), lets `check` refuse the merged
   * value or the current row, then writes it as a `draft` by `adminId` and audits `i18n.update`.
   */
  save(
    context: AuditContext,
    adminId: string,
    input: SaveInput,
    check: (
      merged: { value: string; isIcu: boolean; maxLength: number | null },
      current: StringRow | null,
    ) => void,
  ): Promise<StringRow>;
  /** Locks the row, lets `check` refuse it, marks it reviewed by `adminId`; null if none. */
  review(
    context: AuditContext,
    adminId: string,
    key: string,
    locale: Locale,
    check: (row: StringRow) => void,
  ): Promise<StringRow | null>;
  /**
   * One publish of `locale` in one audited transaction, serialised per locale: reads the newest
   * publish and the locale's `reviewed` and `published` rows (locked), lets `plan` write the
   * snapshot, records it in `i18n_publishes`, moves the reviewed rows to `published` and audits
   * `i18n.publish`.
   */
  publish(
    context: AuditContext,
    adminId: string,
    locale: Locale,
    plan: (
      previous: PublishRecord | null,
      rows: CatalogueRow[],
      existingKeys: ReadonlySet<string>,
    ) => Promise<PublishPlan>,
  ): Promise<PublishPlan & { publishedAt: Date }>;
  /**
   * The bundle import (TRX-036): inserts the rows the locale lacks and never touches one it has,
   * because the database is the source of truth; audits `i18n.import` as the system. Returns how
   * many rows were inserted.
   */
  importStrings(
    context: AuditContext,
    locale: Locale,
    rows: readonly { key: string; value: string; status: 'published' | 'draft' }[],
  ): Promise<number>;
  /**
   * P-1273 (TRX-1047): what a publish of the locale would read, without locking or writing: the
   * newest publish, the `reviewed` and `published` rows, and every key the locale has.
   */
  publishInputs(locale: Locale): Promise<{
    previous: PublishRecord | null;
    rows: CatalogueRow[];
    existingKeys: Set<string>;
  }>;
  /** The newest publish of a locale, or null before the first. */
  latestPublish(locale: Locale): Promise<PublishRecord | null>;
  /** The locale's rows that are `published`: the catalogue before its first publish. */
  publishedStrings(locale: Locale): Promise<Strings>;
}

const FIELD_CODE: Record<ValueProblem['code'], FieldCode> = {
  icu_syntax: 'invalid_format',
  too_long: 'too_long',
  not_translatable: 'not_allowed',
};

const refuseValue = (problem: ValueProblem): never => {
  throw new ProblemError('validation', {
    errors: [{ path: 'value', code: FIELD_CODE[problem.code], message: problem.message }],
  });
};

export interface ServedCatalogue {
  locale: Locale;
  version: number;
  etag: string;
  body: string;
}

/**
 * How long a served catalogue is kept before the newest publish is looked up again. Plan rule 3
 * gives a public config change 60 s to reach clients; a publish reaches them within this.
 */
export const CATALOGUE_CACHE_MS = 15_000;

export const createTranslations = (deps: {
  repository: TranslationsRepository;
  snapshots: SnapshotStore;
  now?: () => number;
}) => {
  const { repository, snapshots } = deps;
  const now = deps.now ?? Date.now;

  /** A snapshot's text, checked against its recorded hash; a missing or altered file is a 503. */
  const readSnapshot = async (record: PublishRecord): Promise<string> => {
    const body = await snapshots.get(record.storageKey);
    if (body === null || sha256Hex(body) !== record.sha256) {
      throw new ProblemError('dependency_unavailable', {
        detail: 'the published catalogue cannot be read',
      });
    }
    return body;
  };

  const served = new Map<Locale, { at: number; catalogue: ServedCatalogue }>();
  let versionsRead: { at: number; versions: Record<Locale, number> } | undefined;
  /** The last body read per locale, so a cache refresh that finds the same version reads no file. */
  const bodies = new Map<Locale, { storageKey: string; body: string }>();

  const loadCatalogue = async (locale: Locale): Promise<ServedCatalogue> => {
    const record = await repository.latestPublish(locale);
    if (!record) {
      const body = serializeCatalogue(locale, 0, await repository.publishedStrings(locale));
      return { locale, version: 0, etag: catalogueETag(locale, 0, sha256Hex(body)), body };
    }
    const kept = bodies.get(locale);
    let body = kept?.storageKey === record.storageKey ? kept.body : undefined;
    if (body === undefined) {
      body = await readSnapshot(record);
      bodies.set(locale, { storageKey: record.storageKey, body });
    }
    return {
      locale,
      version: record.version,
      etag: catalogueETag(locale, record.version, record.sha256),
      body,
    };
  };

  return {
    list: (filters: StringFilters, limit: number, after?: StringPosition) =>
      repository.list(filters, limit, after),

    save: async (context: AuditContext, adminId: string, input: SaveInput) => {
      // Before a locale's first publish its catalogue is its `published` rows (version 0), so
      // turning one into a draft would drop the key from what clients get, and from version 1.
      // A publish since this read only makes the refusal stale, never wrong the other way.
      const hasPublish = (await repository.latestPublish(input.locale)) !== null;
      return repository.save(context, adminId, input, (merged, current) => {
        const problem = valueProblem({ key: input.key, locale: input.locale, ...merged });
        if (problem) refuseValue(problem);
        if (current?.status === 'published' && !hasPublish) {
          throw new ProblemError('illegal_state', { cause: 'publish_first' });
        }
      });
    },

    review: async (
      context: AuditContext,
      adminId: string,
      key: string,
      locale: Locale,
    ): Promise<StringRow> => {
      const row = await repository.review(context, adminId, key, locale, (current) => {
        if (current.status !== 'draft' && current.status !== 'machine') {
          throw new ProblemError('illegal_state', { cause: 'not_reviewable' });
        }
        // Rule 19; `i18n_review_not_editor` refuses it in the database as well.
        if (current.updatedBy === adminId) {
          throw new ProblemError('illegal_state', { cause: 'own_edit' });
        }
      });
      if (!row) throw new ProblemError('not_found');
      return row;
    },

    /**
     * P-1273 (TRX-1047): per locale, how many keys a publish would change now (the count
     * `publish` itself computes: reviewed rows applied, published rows the live snapshot lacks,
     * retired keys dropped), so the console offers a publish exactly when one would not be
     * refused as `nothing_to_publish`. Before a locale's first publish, every `published` row
     * counts (a fresh import). Null for a locale whose live snapshot cannot be read.
     */
    pending: async (): Promise<Record<Locale, number | null>> => {
      const counts = await Promise.all(
        LOCALES.map(async (locale) => {
          const { previous, rows, existingKeys } = await repository.publishInputs(locale);
          let base = {};
          if (previous) {
            const kept = bodies.get(locale);
            let body = kept?.storageKey === previous.storageKey ? kept.body : undefined;
            if (body === undefined) {
              try {
                body = await readSnapshot(previous);
              } catch {
                return null;
              }
              bodies.set(locale, { storageKey: previous.storageKey, body });
            }
            base = (JSON.parse(body) as { strings: Strings }).strings;
          }
          return nextCatalogue(base, rows, existingKeys).changed;
        }),
      );
      return Object.fromEntries(LOCALES.map((locale, i) => [locale, counts[i]!])) as Record<
        Locale,
        number | null
      >;
    },

    publish: (
      context: AuditContext,
      adminId: string,
      locale: Locale,
      options: { allowMassDrop?: boolean } = {},
    ) => {
      // Refused before anything is read or recorded (GAP-MOD02-17).
      if (!snapshots.durable) {
        return Promise.reject(
          new ProblemError(
            'dependency_unavailable',
            {
              detail: 'translations cannot be published here until the snapshot bucket exists',
            },
            { expected: true },
          ),
        );
      }
      return repository.publish(context, adminId, locale, async (previous, rows, existingKeys) => {
        const base = previous
          ? (JSON.parse(await readSnapshot(previous)) as { strings: Strings }).strings
          : {};
        const { strings, changed, dropped } = nextCatalogue(base, rows, existingKeys);
        // P-1095: dropping many keys at once needs the explicit flag, before anything is written.
        if (dropped.length > MAX_DROPPED_KEYS && !options.allowMassDrop) {
          throw new ProblemError('illegal_state', {
            cause: 'mass_drop',
            detail: `this publish would drop ${dropped.length} keys; send allow_mass_drop to confirm`,
          });
        }
        if (changed === 0) throw new ProblemError('illegal_state', { cause: 'nothing_to_publish' });
        const version = (previous?.version ?? 0) + 1;
        const body = serializeCatalogue(locale, version, strings);
        const sha256 = sha256Hex(body);
        const storageKey = snapshotKey(locale, version, sha256);
        try {
          await snapshots.put(storageKey, body);
        } catch {
          throw new ProblemError('dependency_unavailable', {
            detail: 'the snapshot could not be written',
          });
        }
        return {
          version,
          storageKey,
          sha256,
          stringsCount: Object.keys(strings).length,
          changed,
          dropped,
          massDropAllowed: dropped.length > MAX_DROPPED_KEYS,
        };
      });
    },

    /**
     * Seeds the locale from a bundle file (TRX-036). Every refusal is reported and nothing is
     * written; otherwise the rows the database lacks are inserted.
     */
    importBundle: async (
      context: AuditContext,
      locale: Locale,
      bundle: unknown,
    ): Promise<
      { ok: true; offered: number; inserted: number } | { ok: false; problems: string[] }
    > => {
      const plan = importPlan(locale, bundle);
      if (plan.problems.length > 0) return { ok: false, problems: plan.problems };
      const inserted = await repository.importStrings(context, locale, plan.rows);
      return { ok: true, offered: plan.rows.length, inserted };
    },

    /** The catalogue as served, kept for `CATALOGUE_CACHE_MS` per locale. */
    catalogue: async (locale: Locale): Promise<ServedCatalogue> => {
      const cached = served.get(locale);
      if (cached && now() - cached.at < CATALOGUE_CACHE_MS) return cached.catalogue;
      const catalogue = await loadCatalogue(locale);
      served.set(locale, { at: now(), catalogue });
      return catalogue;
    },

    /**
     * The published version of every locale, 0 before its first publish, for `GET /v1/config`
     * (`i18n`, TRX-035): a client fetches the catalogue when this differs from the one it holds.
     * Read from `i18n_publishes` only, never a snapshot, so the config bootstrap does not fail
     * when a snapshot cannot be read; kept for `CATALOGUE_CACHE_MS`, as the catalogue is.
     */
    versions: async (): Promise<Record<Locale, number>> => {
      if (versionsRead && now() - versionsRead.at < CATALOGUE_CACHE_MS) {
        return versionsRead.versions;
      }
      const records = await Promise.all(LOCALES.map((locale) => repository.latestPublish(locale)));
      const versions = Object.fromEntries(
        LOCALES.map((locale, index) => [locale, records[index]?.version ?? 0]),
      ) as Record<Locale, number>;
      versionsRead = { at: now(), versions };
      return versions;
    },
  };
};

export type Translations = ReturnType<typeof createTranslations>;
