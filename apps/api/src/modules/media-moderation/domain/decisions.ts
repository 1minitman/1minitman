// A13 decisions as rules (MOD-04 plan §4.3 rules 16–20, [ADM A13]; MOD-04-API-05, TRX-206).
// Pure: the store reads the row, asks here what the decision does, and writes the answer.

export type MediaDecision = 'approve' | 'reject' | 'hide' | 'escalate';
export type FaceMatch = 'pending' | 'match' | 'no_match' | 'manual_review' | 'not_required';
export type MediaStatus =
  'quarantine' | 'processing' | 'active' | 'hidden' | 'rejected' | 'deleted' | 'failed';
export type ModerationStatus = 'pending' | 'approved' | 'flagged' | 'rejected';

export interface MediaState {
  kind: string;
  status: MediaStatus;
  moderationStatus: ModerationStatus;
  faceMatch: FaceMatch;
  colourFilter: boolean;
  /** The media is the member's main photo (`profile_media.is_main`). */
  isMain: boolean;
}

export interface MediaDecisionInput {
  decision: MediaDecision;
  faceMatch?: 'match' | 'no_match';
  reasonCode?: string;
}

/** What a decision writes. */
export interface MediaPlan {
  status: MediaStatus;
  moderationStatus: ModerationStatus;
  faceMatch: FaceMatch;
  /** `moderation_action_t` of the ledger row and the cases' decision. */
  action: 'approve_media' | 'reject_media' | 'hide_content' | 'escalate';
  /** The audit action. */
  audit: 'media.approve' | 'media.reject' | 'media.hide' | 'media.escalate';
  /** The cases close (decided), or go back to the queue escalated. */
  cases: 'decide' | 'escalate';
  /** What happens to the media's profile slot. */
  slot: 'unhide' | 'remove' | 'hide' | 'none';
  /**
   * Rule 18: the main photo is never hidden alone, and a profile is never shown without one; when
   * a main photo is hidden or rejected, the profile is hidden until a new main photo passes.
   */
  hideProfile: boolean;
  /** The member is told (rule 17). */
  notify: boolean;
}

export type PlanRefusal =
  | { code: 'validation'; path: string; error: 'required' | 'not_allowed'; message: string }
  | { code: 'illegal_state'; detail: string }
  | { code: 'media_not_ready' };

/** Kinds shown on a profile, which carry the face and colour CHECKs. */
const PROFILE_KINDS = new Set(['photo', 'clip']);

/** Why the database would refuse `active`, in words a reviewer reads (the CHECKs on media_assets). */
const activeRefusal = (state: MediaState, faceMatch: FaceMatch): string | null => {
  if (!PROFILE_KINDS.has(state.kind)) return null;
  if (faceMatch !== 'match' && faceMatch !== 'not_required') {
    return 'This photo cannot go live: the face does not match the member’s verified face. Reject it instead.';
  }
  if (state.kind === 'photo' && state.colourFilter) {
    return 'This photo cannot go live: it has a colour filter. Reject it with the colour filter reason.';
  }
  return null;
};

export const planMediaDecision = (
  state: MediaState,
  input: MediaDecisionInput,
): MediaPlan | PlanRefusal => {
  if (state.status === 'deleted') {
    return { code: 'illegal_state', detail: 'The member deleted this media.' };
  }
  if (input.faceMatch && state.faceMatch !== 'manual_review') {
    return {
      code: 'validation',
      path: 'face_match',
      error: 'not_allowed',
      message: 'Only a media waiting on a manual face review takes a face decision.',
    };
  }
  const faceMatch: FaceMatch = input.faceMatch ?? state.faceMatch;
  switch (input.decision) {
    case 'approve': {
      // Rule 16: a manual face review must end in match or no match.
      if (state.faceMatch === 'manual_review' && !input.faceMatch) {
        return {
          code: 'validation',
          path: 'face_match',
          error: 'required',
          message: 'Say whether the face matches before approving.',
        };
      }
      if (PROFILE_KINDS.has(state.kind) && faceMatch === 'pending')
        return { code: 'media_not_ready' };
      const refusal = activeRefusal(state, faceMatch);
      if (refusal) return { code: 'illegal_state', detail: refusal };
      return {
        status: 'active',
        moderationStatus: 'approved',
        faceMatch,
        action: 'approve_media',
        audit: 'media.approve',
        cases: 'decide',
        slot: 'unhide',
        hideProfile: false,
        notify: false,
      };
    }
    case 'reject':
      // Rule 17: with a `media_reject` reason (the store checks the catalogue). The slot goes; a
      // rejected main photo hides the profile too (rule 18).
      if (!input.reasonCode) {
        return {
          code: 'validation',
          path: 'reason_code',
          error: 'required',
          message: 'Pick the reason the member will be told.',
        };
      }
      return {
        status: 'rejected',
        moderationStatus: 'rejected',
        faceMatch,
        action: 'reject_media',
        audit: 'media.reject',
        cases: 'decide',
        slot: 'remove',
        hideProfile: state.isMain,
        notify: true,
      };
    case 'hide':
      // Rule 18: a main photo is never hidden alone; the profile is hidden instead.
      return {
        status: 'hidden',
        moderationStatus: state.moderationStatus,
        faceMatch,
        action: 'hide_content',
        audit: 'media.hide',
        cases: 'decide',
        slot: state.isMain ? 'none' : 'hide',
        hideProfile: state.isMain,
        notify: false,
      };
    case 'escalate':
      return {
        status: state.status,
        moderationStatus: state.moderationStatus,
        faceMatch: state.faceMatch,
        action: 'escalate',
        audit: 'media.escalate',
        cases: 'escalate',
        slot: 'none',
        hideProfile: false,
        notify: false,
      };
  }
};

export interface PromptState {
  removed: boolean;
}

export interface PromptPlan {
  moderationStatus: ModerationStatus;
  remove: boolean;
  action: 'approve_media' | 'remove_content';
  audit: 'prompt.approve' | 'prompt.remove';
}

/**
 * Rule 19: approve, or remove with no Undo. Until the owner adds the `prompt_remove` reasons
 * (GAP-MOD04-12, PLACEHOLDER), a removal takes any well-formed code outside production and is
 * refused in production.
 */
export const planPromptDecision = (
  state: PromptState,
  input: { decision: 'approve' | 'remove'; reasonCode?: string },
  production: boolean,
): PromptPlan | PlanRefusal => {
  if (state.removed) return { code: 'illegal_state', detail: 'This answer was already removed.' };
  if (input.decision === 'approve') {
    return {
      moderationStatus: 'approved',
      remove: false,
      action: 'approve_media',
      audit: 'prompt.approve',
    };
  }
  if (!input.reasonCode) {
    return {
      code: 'validation',
      path: 'reason_code',
      error: 'required',
      message: 'Pick the reason the member will be told.',
    };
  }
  if (production) {
    return {
      code: 'illegal_state',
      detail: 'Prompt removal reasons are not set up yet, so answers cannot be removed here.',
    };
  }
  return {
    moderationStatus: 'rejected',
    remove: true,
    action: 'remove_content',
    audit: 'prompt.remove',
  };
};

/** Rule 20: media kinds a bulk decision refuses (voice is reviewed one at a time). */
export const BULK_REFUSED_KINDS: ReadonlySet<string> = new Set([
  'voice_prompt',
  'voice_intro',
  'chat_voice',
]);
