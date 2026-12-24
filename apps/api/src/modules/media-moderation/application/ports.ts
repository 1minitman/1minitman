import type {
  AdminMediaBulkDecideSchema,
  AdminMediaDecideSchema,
  AdminModerationQueueQuerySchema,
  AdminPromptDecideSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import type { AuditContext, Scope } from '../../admin-access';

// The ports of A13 moderation (MOD-04-API-05, TRX-206).

/** Who is acting: the audit context, the admin and their scopes for `media.moderate`. */
export interface ModerationActor {
  context: AuditContext;
  adminId: string;
  scopes: Scope[];
}

export type QueueQuery = z.output<typeof AdminModerationQueueQuerySchema>;
export type MediaDecideInput = z.output<typeof AdminMediaDecideSchema>;
export type MediaBulkDecideInput = z.output<typeof AdminMediaBulkDecideSchema>;
export type PromptDecideInput = z.output<typeof AdminPromptDecideSchema>;

/** A case as the contracts show it. */
export interface CaseView {
  case_id: string;
  kind: 'media_review' | 'face_mismatch_review';
  status: 'queued' | 'claimed' | 'awaiting_member' | 'decided' | 'closed';
  priority: number;
  sla_due_at: string;
  claimed_by: string | null;
  claimed_at: string | null;
  escalated_at: string | null;
}

/** What a write tells the service, for the events and hooks after commit. */
export interface WriteEffects {
  /** The member whose media or answer changed. */
  memberId: string;
  /** The member's country, the events' scope. */
  country: string | null;
  /** The queues whose cases changed. */
  queues: string[];
  /**
   * The member is told, with this reason and its `decision_reasons.member_message_key` (rule 17,
   * 19; P-0646): null when the reason has none.
   */
  notify: {
    kind: 'media_rejected' | 'prompt_removed';
    reasonCode: string;
    memberMessageKey: string | null;
  } | null;
}

export interface ClaimOutcome {
  media_id: string;
  cases: CaseView[];
  effects: WriteEffects;
}

export interface DecideOutcome {
  media_id: string;
  status: string;
  moderation_status: string;
  face_match: string;
  cases: CaseView[];
  effects: WriteEffects;
}

export interface BulkOutcome {
  decided: number;
  media_ids: string[];
  effects: WriteEffects[];
}

export interface PromptOutcome {
  answer_id: string;
  moderation_status: string;
  removed_at: string | null;
  effects: WriteEffects;
}

/** A `media_reject` reason (P-0891). */
export interface RejectReason {
  code: string;
  label_key: string;
  member_message_key: string | null;
  sort: number;
}

export interface ModerationStore {
  /** The active `media_reject` reasons in `sort` order: what a reject takes (rule 17). */
  rejectReasons(): Promise<RejectReason[]>;
  queue(actor: ModerationActor, query: QueueQuery): Promise<unknown>;
  detail(actor: ModerationActor, mediaId: string): Promise<unknown>;
  claim(actor: ModerationActor, mediaId: string, timeoutMinutes: number): Promise<ClaimOutcome>;
  release(actor: ModerationActor, mediaId: string): Promise<ClaimOutcome>;
  decide(
    actor: ModerationActor,
    mediaId: string,
    input: MediaDecideInput,
    timeoutMinutes: number,
  ): Promise<DecideOutcome>;
  bulkDecide(
    actor: ModerationActor,
    input: MediaBulkDecideInput,
    timeoutMinutes: number,
  ): Promise<BulkOutcome>;
  decidePrompt(
    actor: ModerationActor,
    answerId: string,
    input: PromptDecideInput,
    production: boolean,
  ): Promise<PromptOutcome>;
}

/** Stream events after commit (the admin hub, `media.moderate`). */
export interface ModerationEvents {
  caseClaimed(event: {
    queue: string;
    caseIds: string[];
    mediaId: string | null;
    claimedBy: string | null;
    country: string | null;
  }): Promise<void>;
  queueCounts(event: { queue: string; country: string | null }): Promise<void>;
}

/**
 * Tells the member of a rejection or removal (rule 17, 19). No template exists yet: MOD-11 seeds
 * "media rejected" and "prompt removed" (TRX-059), so until then it sends nothing
 * (GAP-MOD04-13, PLACEHOLDER).
 */
export type MemberNotifier = (notice: {
  kind: 'media_rejected' | 'prompt_removed';
  memberId: string;
  reasonCode: string;
  /** The reason's member message, the template MOD-11's sender renders (P-0646). */
  memberMessageKey: string | null;
}) => Promise<void>;
