import type {
  ACCOUNT_STATUSES,
  AdminConsentAggregateSchema,
  AdminDataExportSchema,
  AdminDeletionItemSchema,
  AdminLegalHoldSchema,
  LegalHoldScope,
  LegalHoldStatus,
  AdminPrivacyRequestReveal,
  AdminPrivacyRequestSchema,
  PrivacyRequestKind,
  PrivacyRequestStatus,
  AdminConsentHistoryItemSchema,
  ConsentHistoryItemSchema,
  ConsentRecordKind,
  CurrentConsentSchema,
  DeletionReason,
  DeletionStatus,
  MemberDataExportSchema,
  SensitiveConsentKind,
} from '@1minitman/contracts';
import type { ReauthMethod, ReauthWindowMethod } from '../../../platform/auth';
import type { z } from 'zod';
import type { ListPage } from '../../../platform/pagination';
import type { AuditContext } from '../../admin-access';
import type { ConsentAction } from '../domain/consents';

// The ports of the consent read side and sensitive withdrawal (MOD-16-API-02). None of them
// carries a genotype or faith answer: the stores never read `profile_answers`.

export type CurrentConsent = z.infer<typeof CurrentConsentSchema>;
/** The account status a Keep puts back (P-0801). */
export type KeptStatus = (typeof ACCOUNT_STATUSES)[number];
export type ConsentHistoryItem = z.infer<typeof ConsentHistoryItemSchema>;
export type AdminConsentHistoryItem = z.infer<typeof AdminConsentHistoryItemSchema>;
export type AdminConsentAggregate = z.infer<typeof AdminConsentAggregateSchema>;

/** A page query of a consent history: newest first. */
export interface HistoryQuery {
  limit: number;
  cursor?: string;
}

/** The consent row a switch writes (rule 10; marketing, P-1485). */
export interface SensitiveConsentRow {
  kind: SensitiveConsentKind | 'marketing';
  action: ConsentAction;
  version: string;
  ip: string | null;
  userAgent: string | null;
}

/** One member transaction (`app_api`, row-level security), with the `users` row locked. */
export interface MemberConsentTx {
  /** Locks the member's row; null when the account is gone. */
  lockAccount(): Promise<{ locale: string; status: KeptStatus } | null>;
  /** The newest action of each sensitive kind (`v_current_consents`). */
  currentSensitive(): Promise<Partial<Record<SensitiveConsentKind, ConsentAction>>>;
  /** The newest `marketing` action (`v_current_consents`); undefined when there is none. */
  currentMarketing(): Promise<ConsentAction | undefined>;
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

// ---- Account deletion and Keep (MOD-16-API-04; plan rules 13–17; TRX-407) -------------------

/** What `POST /v1/me/deletion` records (the note is never logged or audited). */
export interface DeletionInput {
  reasons: DeletionReason[];
  note: string | null;
  storyOptIn: boolean;
}

/** One member transaction (`app_api`, row-level security) of a deletion request. */
export interface MemberDeletionTx {
  /** Rule 16: an App Store or Google Play subscription is live. */
  storeSubscriptionLive(): Promise<boolean>;
  /**
   * request_account_deletion() (migration 0196): schedules the deletion, sets
   * `deletion_pending`, hides the profile. Throws 409 `deletion_state` when refused.
   */
  schedule(
    input: DeletionInput & { reauthMethod: ReauthMethod; storeWarned: boolean },
  ): Promise<Date>;
  /** The member's sessions not yet revoked, locked. */
  liveSessions(): Promise<string[]>;
  /** Ends the sessions as `deletion`, and forgets their devices' push tokens. */
  endSessions(sessionIds: string[]): Promise<void>;
  /** Queues N20 with the erasure date. */
  queueNotice(scheduledFor: Date): Promise<void>;
}

export interface MemberDeletionStore {
  inTransaction<T>(memberId: string, run: (tx: MemberDeletionTx) => Promise<T>): Promise<T>;
  /**
   * cancel_account_deletion() (migration 0196). Throws 409 `deletion_state` when refused. Answers
   * the status the account went back to.
   */
  keep(memberId: string): Promise<KeptStatus>;
}

/** The re-auth window and the deny list, as the member token service keeps them (MOD-03). */
export interface DeletionSessions {
  /** The method of the session's open re-auth window; `unknown` or null refuse. Rejects: 503. */
  reauthMethod(sessionId: string): Promise<ReauthWindowMethod | null>;
  /** Puts sessions on the deny list. Rejects when Redis fails: the transaction rolls back. */
  deny(sessionIds: string[]): Promise<void>;
}

/** One row of A36 Deletions. */
export type AdminDeletionItem = z.infer<typeof AdminDeletionItemSchema>;

export interface AdminDeletionQuery extends HistoryQuery {
  status?: DeletionStatus;
  /** The asking admin: the hold reference is shown only to holders of `privacy.legal_holds`. */
  adminId: string;
}

/** A36 Deletions on the admin login (BYPASSRLS). */
export interface AdminDeletionReads {
  list(query: AdminDeletionQuery): Promise<ListPage & { items: AdminDeletionItem[] }>;
}

// ---- A36 legal holds (MOD-16-API-05a; TRX-480) -------------------------------------------------

export type AdminLegalHold = z.infer<typeof AdminLegalHoldSchema>;

export interface AdminLegalHoldQuery extends HistoryQuery {
  status?: LegalHoldStatus;
  scopeKind?: LegalHoldScope;
  scopeId?: string;
  /** Only holds still protecting whose `review_at` has passed. */
  reviewDue?: boolean;
}

/** A36 legal holds on the admin login (BYPASSRLS). Not audited (plan §4.1). */
export interface AdminLegalHoldReads {
  list(query: AdminLegalHoldQuery): Promise<ListPage & { items: AdminLegalHold[] }>;
  get(id: string): Promise<AdminLegalHold | null>;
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

// ---- A36 privacy request register (MOD-16-API-05b; TRX-481) ------------------------------------

export type AdminPrivacyRequest = z.infer<typeof AdminPrivacyRequestSchema>;

export interface AdminPrivacyRequestQuery extends HistoryQuery {
  /** The asking admin. */
  adminId: string;
  status?: PrivacyRequestStatus;
  kind?: PrivacyRequestKind;
  source?: string;
  userId?: string;
  overdue?: boolean;
}

export type AdminPrivacyRequestWrite =
  | { ok: true; value: AdminPrivacyRequest }
  | {
      ok: false;
      code: 'not_found' | 'illegal_state' | 'validation';
      detail?: string;
      /** The refused field of a `validation` refusal; `user_id` when absent. */
      path?: string;
    };

/** A36 privacy requests on the admin login (BYPASSRLS); each write is one audited transaction. */
export interface AdminPrivacyRequestStore {
  list(query: AdminPrivacyRequestQuery): Promise<ListPage & { items: AdminPrivacyRequest[] }>;
  get(adminId: string, id: string): Promise<AdminPrivacyRequest | null>;
  create(
    context: AuditContext,
    input: {
      kind: PrivacyRequestKind;
      source: 'email' | 'admin';
      userId?: string;
      contactEmail?: string;
      field?: string;
      notes?: string;
    },
  ): Promise<AdminPrivacyRequestWrite>;
  update(
    context: AuditContext,
    id: string,
    input: {
      status?: 'in_progress';
      notes?: string;
      identityVerified?: boolean;
      /** The evidence list, whole (P-0759): this request's processed files, each once. */
      evidenceIds?: string[];
    },
  ): Promise<AdminPrivacyRequestWrite>;
  complete(context: AuditContext, id: string, note: string): Promise<AdminPrivacyRequestWrite>;
  reject(context: AuditContext, id: string, reason: string): Promise<AdminPrivacyRequestWrite>;
  /** GAP-MOD16-45 (P-0758): the requester withdrew; unbuilt exports go, a building one refuses. */
  withdraw(context: AuditContext, id: string, reason: string): Promise<AdminPrivacyRequestWrite>;
  /**
   * The requester's address, unmasked, with the `privacy.request.reveal` row naming the field
   * (P-0713, GAP-MOD16-55); null for an unknown request, after its `.denied` row.
   */
  reveal(
    context: Extract<AuditContext, { actorKind: 'admin' }>,
    id: string,
  ): Promise<AdminPrivacyRequestReveal | null>;
  /** Whether the admin also holds `privacy.requests` (the reveal's guard is `users.pii.read`). */
  holdsRequests(adminId: string): Promise<boolean>;
}
