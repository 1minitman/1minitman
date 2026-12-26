import type { ListPage, ListQuery } from '../../../platform/pagination/keyset-list';
import { ProblemError } from '../../../platform/errors';
import type { Scope } from '../domain/scope';
import type { Caller } from './sign-in-ports';

// Console exports (GAP-MOD01-05 (d), rule 40, TRX-118): an admin's own files, and a signed link
// to one. The files are built by `exports.admin.build` and deleted by `exports.admin.purge`
// (MOD-01-WRK-02). P-1043 (TRX-819): the link lives min(`admin.export_link_ttl_minutes`, the
// file's time left), and a holder of the export's permission in a narrower scope than global gets
// it only when a check its page registered says the export is inside those scopes.

export type ExportStatus = 'queued' | 'building' | 'ready' | 'expired' | 'failed';

/** An `admin_exports` row as the console sees it. `rowCount` and `bytes` are decimal text. */
export interface ExportRow {
  id: string;
  module: string;
  kind: string;
  format: string;
  status: ExportStatus;
  filters: Record<string, unknown>;
  createdAt: Date;
  expiresAt: Date | null;
  rowCount: string | null;
  bytes: string | null;
  error: string | null;
  downloadCount: number;
  downloadedAt: Date | null;
}

export interface ExportListFilters {
  status?: ExportStatus;
  module?: string;
}

/** What the link needs of a ready export, read under a row lock inside the audited write. */
export interface LockedExport {
  status: ExportStatus;
  permissionKey: string;
  module: string;
  storageKey: string | null;
  expiresAt: Date | null;
}

/** What a scope check needs of one export (P-1043 (TRX-819)). */
export interface ExportScopeSubject {
  permissionKey: string;
  module: string;
  kind: string;
  filters: Record<string, unknown>;
}

/**
 * P-1043 (TRX-819): whether the caller's non-global `scopes` for the export's permission cover
 * the export. A page whose exports a scoped holder may make registers one (A09: every member in
 * scope); an export with no check is downloaded only under a global grant.
 */
export type ExportScopeCheck = (input: {
  adminId: string;
  scopes: readonly Scope[];
  subject: ExportScopeSubject;
}) => Promise<boolean>;

/** The per-page scope checks, registered once at start-up (P-1043 (TRX-819)). */
export interface ExportScopeChecks {
  register(module: string, check: ExportScopeCheck): void;
  get(module: string): ExportScopeCheck | undefined;
}

export const createExportScopeChecks = (): ExportScopeChecks => {
  const checks = new Map<string, ExportScopeCheck>();
  return {
    register(module, check) {
      if (checks.has(module)) throw new Error(`an export scope check for ${module} is registered`);
      checks.set(module, check);
    },
    get: (module) => checks.get(module),
  };
};

export interface ExportAuthority {
  caller: Caller;
  adminId: string;
  sessionId: string;
}

export interface ExportsRepository {
  list(
    adminId: string,
    query: ListQuery,
    filters: ExportListFilters,
  ): Promise<ListPage & { items: ExportRow[] }>;
  /** Only the caller's own export; another admin's is null, as a missing one is. */
  get(adminId: string, id: string): Promise<ExportRow | null>;
  /** The `permission_key` of the caller's own export, for the per-export guard; null if none. */
  permissionOf(adminId: string, id: string): Promise<string | null>;
  /** P-1043 (TRX-819): what the scope check reads of the caller's own export; null if none. */
  scopeSubjectOf(adminId: string, id: string): Promise<ExportScopeSubject | null>;
  /** P-1043 (TRX-819): the raw `admin.export_link_ttl_minutes`, read on every link. */
  linkTtlMinutes(): Promise<unknown>;
  /**
   * In one audited transaction: locks the caller's export, lets `decide` refuse it, then counts
   * the download and writes `<module>.export.download`. Null when there is no such export.
   */
  recordDownload<T>(
    authority: ExportAuthority,
    id: string,
    decide: (row: LockedExport) => T,
  ): Promise<T | null>;
}

/** Signs a GET of an object in the `exports` bucket for `seconds`. */
export type ExportLinkSigner = (key: string, seconds: number) => { url: string };

/** P-1043 (TRX-819): `admin.export_link_ttl_minutes`'s seeded value and bounds (migration 0322). */
export const EXPORT_LINK_TTL_MINUTES = { fallback: 60, min: 5, max: 60 } as const;

/**
 * P-1043 (TRX-819): the key's value held to its bounds, 5 to 60 minutes, as `clampDownloadSeconds`
 * holds `storage.download_url_seconds` (P-0995): the database does not enforce a key's bounds. A
 * value that is not a number reads as the seeded 60.
 */
export const clampExportLinkMinutes = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(
        EXPORT_LINK_TTL_MINUTES.max,
        Math.max(EXPORT_LINK_TTL_MINUTES.min, Math.floor(value)),
      )
    : EXPORT_LINK_TTL_MINUTES.fallback;

export const createExports = (deps: {
  repository: ExportsRepository;
  /** Null when the API has no storage settings: the link answers `dependency_unavailable`. */
  sign: ExportLinkSigner | null;
  /** P-1043 (TRX-819): the caller's scopes for a permission (`adminScopes`). */
  scopesOf?: (adminId: string, permission: string) => Promise<Scope[]>;
  /** P-1043 (TRX-819): the per-page scope checks; none registered, only a global grant passes. */
  scopeChecks?: ExportScopeChecks;
  now?: () => Date;
}) => {
  const now = deps.now ?? (() => new Date());

  /**
   * P-1043 (TRX-819): a global grant of the export's permission covers every export; a narrower
   * one only through the check its page registered. No export, or no scopes: false.
   */
  const inScope = async (adminId: string, id: string): Promise<boolean> => {
    const subject = await deps.repository.scopeSubjectOf(adminId, id);
    if (!subject) return false;
    const scopes = deps.scopesOf ? await deps.scopesOf(adminId, subject.permissionKey) : [];
    if (scopes.some((scope) => scope.kind === 'global')) return true;
    const check = deps.scopeChecks?.get(subject.module);
    if (!check || scopes.length === 0) return false;
    return check({ adminId, scopes, subject });
  };

  return {
    list: (adminId: string, query: ListQuery & ExportListFilters) => {
      const { status, module, ...page } = query;
      return deps.repository.list(adminId, page, {
        ...(status ? { status } : {}),
        ...(module ? { module } : {}),
      });
    },

    get: async (adminId: string, id: string) => {
      const row = await deps.repository.get(adminId, id);
      if (!row) throw new ProblemError('not_found');
      return row;
    },

    permissionOf: (adminId: string, id: string) => deps.repository.permissionOf(adminId, id),

    /**
     * P-1043 (TRX-819): signed for min(`admin.export_link_ttl_minutes`, the file's time left), so
     * the link never outlives the file (rule 40). Refusals roll the audited write back, so only a
     * link actually given is counted. A caller whose scopes do not cover the export is answered
     * as for an export that is not there.
     */
    downloadLink: async (authority: ExportAuthority, id: string) => {
      const { sign } = deps;
      if (!sign) throw new ProblemError('dependency_unavailable');
      if (!(await inScope(authority.adminId, id))) throw new ProblemError('not_found');
      const ttlSeconds = clampExportLinkMinutes(await deps.repository.linkTtlMinutes()) * 60;
      const at = now();
      const link = await deps.repository.recordDownload(authority, id, (row) => {
        if (row.status === 'expired') throw new ProblemError('expired');
        if (row.status !== 'ready' || !row.storageKey || !row.expiresAt) {
          throw new ProblemError('illegal_state');
        }
        const left = Math.floor((row.expiresAt.getTime() - at.getTime()) / 1000);
        // Ready but past its life: the purge has not run yet; the file is gone for the console.
        if (left < 1) throw new ProblemError('expired');
        const seconds = Math.min(left, ttlSeconds);
        const signed = sign(row.storageKey, seconds);
        return { url: signed.url, expiresAt: new Date(at.getTime() + seconds * 1000) };
      });
      if (!link) throw new ProblemError('not_found');
      return link;
    },
  };
};

export type Exports = ReturnType<typeof createExports>;
