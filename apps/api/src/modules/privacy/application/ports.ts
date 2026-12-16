import type {
  AdminConsentAggregateSchema,
  AdminConsentHistoryItemSchema,
  ConsentHistoryItemSchema,
  ConsentRecordKind,
  CurrentConsentSchema,
  SensitiveConsentKind,
} from '@1minitman/contracts';
import type { AdminDataExportSchema, MemberDataExportSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import type { ListPage } from '../../../platform/pagination';
import type { AuditContext } from '../../admin-access';
import type { ConsentAction } from '../domain/consents';

// The ports of the consent read side and sensitive withdrawal (MOD-16-API-02). None of them
// carries a genotype or faith answer: the stores never read `profile_answers`.

export type CurrentConsent = z.infer<typeof CurrentConsentSchema>;
export type ConsentHistoryItem = z.infer<typeof ConsentHistoryItemSchema>;
export type AdminConsentHistoryItem = z.infer<typeof AdminConsentHistoryItemSchema>;
export type AdminConsentAggregate = z.infer<typeof AdminConsentAggregateSchema>;

/** A page query of a consent history: newest first. */
export interface HistoryQuery {
  limit: number;
  cursor?: string;
}

/** The consent row a switch writes (rule 10). */
export interface SensitiveConsentRow {
  kind: SensitiveConsentKind;
  action: ConsentAction;
  version: string;
  ip: string | null;
  userAgent: string | null;
}

/** One member transaction (`app_api`, row-level security), with the `users` row locked. */
export interface MemberConsentTx {
  /** Locks the member's row; null when the account is gone. */
  lockAccount(): Promise<{ locale: string } | null>;
  /** The newest action of each sensitive kind (`v_current_consents`). */
  currentSensitive(): Promise<Partial<Record<SensitiveConsentKind, ConsentAction>>>;
  insertConsent(row: SensitiveConsentRow): Promise<void>;
  /** The open `erase_sensitive` request's due date per kind (status open or in progress). */
  openErasures(): Promise<Partial<Record<SensitiveConsentKind, Date>>>;
  /** Opens an `erase_sensitive` request for the kind, due `days` from now; answers its due date. */
  openErasure(kind: SensitiveConsentKind, days: number): Promise<Date>;
}

export interface MemberConsentStore {
  /** The member's language; null when the account is gone. */
  locale(memberId: string): Promise<string | null>;
  /** `privacy.sla_days.erase_sensitive` as stored (JSON), undefined when the key is missing. */
  eraseSlaDays(): Promise<unknown>;
  inTransaction<T>(memberId: string, run: (tx: MemberConsentTx) => Promise<T>): Promise<T>;
  /** The member's current state per kind and one page of their history. */
  read(
    memberId: string,
    query: HistoryQuery,
  ): Promise<{ current: CurrentConsent[] } & ListPage & { items: ConsentHistoryItem[] }>;
}

export interface AdminConsentQuery extends HistoryQuery {
  userId?: string;
  kind?: ConsentRecordKind;
}

export type AdminConsentsResult =
  | {
      ok: true;
      value: {
        aggregates: AdminConsentAggregate[];
        member: {
          user_id: string;
          current: CurrentConsent[];
          history: ListPage & { items: AdminConsentHistoryItem[] };
        } | null;
      };
    }
  | { ok: false; code: 'not_found' };

/** A36 Consents on the admin login (BYPASSRLS): counts, and one member when asked. */
export interface AdminConsentReads {
  read(query: AdminConsentQuery): Promise<AdminConsentsResult>;
}

// ---- the member data export and A36 Exports (MOD-16-API-03; TRX-411) --------------------------

export type MemberDataExport = z.infer<typeof MemberDataExportSchema>;
export type AdminDataExport = z.infer<typeof AdminDataExportSchema>;

/** The member's latest export as the download link reads it: the row, with its storage key. */
export interface LatestExport {
  row: MemberDataExport;
  storageKey: string | null;
}

/** The member side on the member login (`app_api`, row-level security: own rows only). */
export interface MemberExportStore {
  /**
   * Files today's request (status `requested`, rule 11). When the member already has one today
   * (`UNIQUE (user_id, requested_on)`), nothing is written and the start of the next day is given.
   */
  request(memberId: string): Promise<{ created: MemberDataExport } | { nextAllowedAt: Date }>;
  /** The member's latest export (by `requested_at`), or null when they have never asked. */
  latest(memberId: string): Promise<MemberDataExport | null>;
  /**
   * In one member transaction: reads the latest export, lets `decide` refuse it or sign its link,
   * then records the download through `record_export_download()` (migration 0197). Null when the
   * member has no export. A refusal of the function is a `ProblemError` (409, 410 or 404).
   */
  downloadLatest<T>(memberId: string, decide: (latest: LatestExport) => T): Promise<T | null>;
}

export interface AdminExportQuery extends HistoryQuery {
  status?: AdminDataExport['status'];
}

export type AdminExportWrite =
  | { ok: true; created: boolean; value: AdminDataExport }
  | { ok: false; code: 'not_found' | 'illegal_state'; detail?: string };

/** A36 Exports on the admin login (BYPASSRLS); each write is one audited transaction. */
export interface AdminExportStore {
  list(query: AdminExportQuery): Promise<ListPage & { items: AdminDataExport[] }>;
  /** Rulings Q2–Q4: the export of an `access` or `export` request, or today's row linked to it. */
  createForRequest(context: AuditContext, requestId: string): Promise<AdminExportWrite>;
  /** Only `failed` → `requested`, the error cleared. */
  retry(context: AuditContext, exportId: string): Promise<AdminExportWrite>;
}
