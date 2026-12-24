import type { MEDIA_PROCESS_JOB, MediaProcessJob } from '@1minitman/contracts';
import type { ProfileChange } from '../domain/profile';
import type { UpgradeStepRef } from '../domain/upgrade-steps';
import type { StrengthInputs, StrengthPlan } from '@1minitman/db';

/** One member's profile row with its languages, as stored. */
export interface ProfileRow {
  nickname: string;
  nickname_is_default: boolean;
  nickname_changed_at: string | null;
  intention: string;
  bio: string | null;
  height_cm: number | null;
  relationship_history: string | null;
  job_title: string | null;
  employer: string | null;
  show_employer: boolean;
  industry_id: number | null;
  profile_strength: number;
  premium_sections_done: string[];
  version: number;
  languages: string[];
}

export interface MediaSlotRow {
  media_id: string;
  kind: 'photo' | 'clip';
  position: number;
  is_main: boolean;
  status: string;
  face_match: string;
  moderation_status: string;
  hidden_reason: string | null;
  /** A short-lived signed GET of the processed rendition; null while still processing (P-0407). */
  url: string | null;
  url_expires_at: string | null;
}

export type ProfileUpdate =
  { outcome: 'updated'; version: number } | { outcome: 'stale' | 'missing' };

export type { StrengthPlan };

/** The member's rows inside one member transaction (every method is bound to that member). */
export interface ProfileTx {
  locale(): Promise<string>;
  profile(): Promise<ProfileRow | null>;
  mediaSlots(): Promise<MediaSlotRow[]>;
  promptPositions(): Promise<number[]>;
  upgradeProgress(): Promise<{ premium: string[]; gold: string[] }>;
  /** Records upgrade flow steps as done, once each (P-0877). */
  completeUpgradeSteps(steps: readonly UpgradeStepRef[]): Promise<void>;
  strengthInputs(plan: StrengthPlan): Promise<StrengthInputs>;
  config(key: string): Promise<unknown>;
  knownLanguages(codes: readonly string[]): Promise<Set<string>>;
  industryExists(id: number): Promise<boolean>;
  update(expected: number, change: ProfileChange): Promise<ProfileUpdate>;
  writeStrength(score: number): Promise<void>;
}

export interface ProfileStore {
  inTransaction<T>(memberId: string, run: (tx: ProfileTx) => Promise<T>): Promise<T>;
}

// ---- MOD-04-API-04: the member's media (upload, complete, order, main, delete, restore, review).

/** One of the member's own `media_assets` rows, as the media routes need it. */
export interface MediaAssetRow {
  id: string;
  kind: string;
  status: string;
  face_match: string;
  moderation_status: string;
  mime_type: string;
  bytes: number;
  /** Hex; null only for rows written without one (never by `POST /v1/media/upload-url`). */
  sha256: string | null;
  storage_key: string;
  deleted_at: Date | null;
  /** P-0886: the plan an upgrade flow took it for; null outside one. */
  upgrade_plan: 'premium' | 'gold' | null;
}

export interface NewUpload {
  kind: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  /** P-0886: the plan an honoured `upgrade_plan` names; null outside a flow. */
  upgradePlan: 'premium' | 'gold' | null;
}

/**
 * The member's media rows inside one member transaction, which holds the member's media lock
 * (every write of one member's media runs one at a time, so a cap or a slot is never raced).
 */
export interface MediaTx {
  config(key: string): Promise<unknown>;
  /** Records upgrade flow steps as done, once each (P-0877). */
  completeUpgradeSteps(steps: readonly UpgradeStepRef[]): Promise<void>;
  /** P-0886: a role's cap from `role_entitlements` (null: no limit; undefined: no row). */
  roleLimit(role: string, key: string): Promise<number | null | undefined>;
  /** P-0886: hides a just-appended slot as `pending_upgrade` (0256's `hide_pending_upgrade`). */
  hidePendingUpgrade(mediaId: string): Promise<void>;
  /**
   * The newest `biometric` consent record is a withdrawal (rule 7: refused when withdrawn). No
   * record at all is not a withdrawal: MOD-06 asks for the grant only after a main photo (P-0671).
   */
  biometricConsentWithdrawn(): Promise<boolean>;
  /** An upload of this kind and hash still in quarantine (the idempotent repeat). */
  pendingUpload(kind: string, sha256: string): Promise<MediaAssetRow | null>;
  redeclare(mediaId: string, mimeType: string, bytes: number): Promise<MediaAssetRow>;
  /** Slots of the kind plus the uploads of the kind that are live and hold no slot yet. */
  capUsed(kind: string): Promise<number>;
  insertUpload(upload: NewUpload): Promise<MediaAssetRow>;
  /** The member's own asset, deleted or not; null for any other id. */
  asset(mediaId: string): Promise<MediaAssetRow | null>;
  markProcessing(mediaId: string): Promise<void>;
  /** Every slot of the member, by position. */
  slots(): Promise<MediaSlotRow[]>;
  /** Adds the asset at the end of its kind. */
  appendSlot(mediaId: string, kind: 'photo' | 'clip'): Promise<void>;
  removeSlot(mediaId: string): Promise<void>;
  /**
   * Rewrites the positions of one kind: `ids` (every slot of the kind) take 1, 2, … in order;
   * `mainId`, when given, is the main photo. Hidden reasons and dates are kept.
   */
  rewriteSlots(
    kind: 'photo' | 'clip',
    ids: readonly string[],
    mainId: string | null,
  ): Promise<void>;
  softDelete(mediaId: string, at: Date, purgeAfter: Date): Promise<void>;
  restore(mediaId: string): Promise<void>;
  /** The open face-mismatch case of the asset, if any. */
  reviewCase(mediaId: string): Promise<string | null>;
  /** `face_match = 'manual_review'` and a `face_mismatch_review` case; null when one exists. */
  openReviewCase(mediaId: string, slaDueAt: Date): Promise<string | null>;
  recomputeStrength(plan: StrengthPlan): Promise<void>;
}

export interface MediaStore {
  inTransaction<T>(memberId: string, run: (tx: MediaTx) => Promise<T>): Promise<T>;
}

/**
 * Hands a completed upload to `media.process` (MOD-04-WRK-01). Called inside the transaction that
 * moves the asset to `processing`, so a failed hand-off rolls the completion back. The API's
 * database login cannot reach the pg-boss schema (roles.sql: `app_queue` alone owns it) and the
 * repository has no general outbox table, so the default (`pendingRowMediaQueue`) writes nothing
 * more: as for webhooks (`pendingRowWebhookQueue`), the committed `processing` row is the durable
 * job, and the worker sends it to pg-boss with this payload and singleton key.
 */
export interface MediaJobQueue {
  enqueue(job: {
    name: typeof MEDIA_PROCESS_JOB;
    data: MediaProcessJob;
    /** The media id: pg-boss collapses duplicates. */
    singletonKey: string;
  }): Promise<void>;
}
