import type { ListPage, ListQuery } from '../../../platform/pagination/keyset-list';
import { ProblemError } from '../../../platform/errors';
import type { Caller } from './sign-in-ports';

// Console exports (GAP-MOD01-05 (d), rule 40, TRX-118): an admin's own files, and a signed link
// to one that lives exactly as long as the file. The files are built by `exports.admin.build`
// and deleted by `exports.admin.purge` (MOD-01-WRK-02).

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

/** SigV4 links last at most 7 days; the file lives at most 24 hours, so this never binds. */
const MAX_LINK_SECONDS = 7 * 24 * 3600;

export const createExports = (deps: {
  repository: ExportsRepository;
  /** Null when the API has no storage settings: the link answers `dependency_unavailable`. */
  sign: ExportLinkSigner | null;
  now?: () => Date;
}) => {
  const now = deps.now ?? (() => new Date());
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
     * The link ends when the file does (rule 40): signed for the time left until `expires_at`.
     * Refusals roll the audited write back, so only a link actually given is counted.
     */
    downloadLink: async (authority: ExportAuthority, id: string) => {
      const { sign } = deps;
      if (!sign) throw new ProblemError('dependency_unavailable');
      const at = now();
      const link = await deps.repository.recordDownload(authority, id, (row) => {
        if (row.status === 'expired') throw new ProblemError('expired');
        if (row.status !== 'ready' || !row.storageKey || !row.expiresAt) {
          throw new ProblemError('illegal_state');
        }
        const seconds = Math.floor((row.expiresAt.getTime() - at.getTime()) / 1000);
        // Ready but past its life: the purge has not run yet; the file is gone for the console.
        if (seconds < 1) throw new ProblemError('expired');
        const signed = sign(row.storageKey, Math.min(seconds, MAX_LINK_SECONDS));
        return { url: signed.url, expiresAt: new Date(at.getTime() + seconds * 1000) };
      });
      if (!link) throw new ProblemError('not_found');
      return link;
    },
  };
};

export type Exports = ReturnType<typeof createExports>;
