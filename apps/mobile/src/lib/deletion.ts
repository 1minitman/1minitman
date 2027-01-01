import {
  DeletionScheduledSchema,
  DELETION_NOTE_MAX,
  MEMBER_DELETION_REASONS,
  type MemberDeletionReason,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { create } from 'zustand';
import { api, parseResponse } from './api';

/**
 * Account deletion and Keep (MOD-16-MOB-03, P-1433; plan §3 AS2–AS5, rules 15–17; [UF §15.16]).
 * AS2 collects the reasons, AS3 re-authenticates and asks for the typed word, then
 * `POST /v1/me/deletion` schedules the erasure 14 days out, revokes every session and makes the
 * account `deletion_pending`. Any sign-in before then reaches AS5, whose Keep is
 * `DELETE /v1/me/deletion`. The typed word is the app's own check and is never sent (ruling Q9).
 */

export { DELETION_NOTE_MAX, MEMBER_DELETION_REASONS };
export type { MemberDeletionReason };
export type DeletionScheduled = z.infer<typeof DeletionScheduledSchema>;

/** What AS2 hands to AS3. */
export interface DeletionDraft {
  reasons: MemberDeletionReason[];
  note: string;
  storyOptIn: boolean;
}

export const EMPTY_DRAFT: DeletionDraft = { reasons: [], note: '', storyOptIn: false };

type Call = (
  path: string,
  init?: { params?: { header?: Record<string, string> }; body?: unknown },
) => Promise<{ data?: unknown }>;
/** The verbs these calls use, as `api` has them (tests pass their own). */
export interface DeletionClient {
  POST: Call;
  DELETE: Call;
}

export interface DeletionCalls {
  /** `POST /v1/me/deletion`; the key is kept across the re-authentication retry. */
  request: (draft: DeletionDraft, idempotencyKey: string) => Promise<DeletionScheduled>;
  /** `DELETE /v1/me/deletion`: Keep (rule 17). */
  keep: () => Promise<void>;
}

/** The request body: each reason once, in the API's order; an empty note is not sent. */
export const requestBody = (draft: DeletionDraft) => {
  const note = draft.note.trim();
  return {
    reasons: MEMBER_DELETION_REASONS.filter((reason) => draft.reasons.includes(reason)),
    ...(note ? { reason_note: note } : {}),
    story_opt_in: draft.storyOptIn,
  };
};

export const createDeletionCalls = (client: DeletionClient): DeletionCalls => ({
  request: async (draft, idempotencyKey) =>
    parseResponse(
      DeletionScheduledSchema,
      (
        await client.POST('/v1/me/deletion', {
          params: { header: { 'idempotency-key': idempotencyKey } },
          body: requestBody(draft),
        })
      ).data,
    ),
  keep: async () => {
    await client.DELETE('/v1/me/deletion');
  },
});

export const deletionCalls = createDeletionCalls(api as unknown as DeletionClient);

/** AS3's typed confirmation: the word, in any case, around any spaces. */
export const CONFIRM_WORD = 'DELETE';
export const confirmMatches = (typed: string) => typed.trim().toUpperCase() === CONFIRM_WORD;

/** The note's length as the API counts it (code points), for the counter and the limit. */
export const noteLength = (note: string) => Array.from(note).length;

const DAY_MS = 24 * 60 * 60 * 1000;

/** AS5's days left until erasure: whole days, rounded up, never below 0. */
export const daysLeft = (scheduledFor: string, now: number) =>
  Math.max(0, Math.ceil((Date.parse(scheduledFor) - now) / DAY_MS));

interface DraftState {
  draft: DeletionDraft;
  /**
   * When the deletion AS3 just set runs: AS4 shows only while this is held, so AS4 is reached
   * only from AS3 in this launch, never by a link. Kept in memory only.
   */
  scheduledFor: string | null;
  setDraft: (draft: DeletionDraft) => void;
  clear: () => void;
  /** AS3's success: the draft is done with and AS4's date is held. */
  scheduled: (scheduledFor: string) => void;
  /** AS4's Close. */
  closed: () => void;
}

/** AS2's answers while the member is on AS3, then the date AS4 shows. */
export const useDeletionDraft = create<DraftState>((set) => ({
  draft: EMPTY_DRAFT,
  scheduledFor: null,
  setDraft: (draft) => set({ draft }),
  clear: () => set({ draft: EMPTY_DRAFT }),
  scheduled: (scheduledFor) => set({ draft: EMPTY_DRAFT, scheduledFor }),
  closed: () => set({ scheduledFor: null }),
}));
