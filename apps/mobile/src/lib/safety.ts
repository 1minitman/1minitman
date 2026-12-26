import {
  BLOCK_SURFACES,
  BlockedMemberPageSchema,
  BlockSchema,
  HiddenMemberPageSchema,
  MemberOptionsPageSchema,
  MemberReportReasonOptionSchema,
  REPORT_CONTEXTS,
  ReportCreatedSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';
import { useEffect, useState } from 'react';

/**
 * MOD-09's member calls (P-0747, TRX-524). Blocking is instant and silent (rule 9) and online only:
 * it is never queued (block is not an outbox action), so a screen offers it only with a
 * connection. Undo is `DELETE /v1/blocks/{id}` before `undo_until` (`block.undo_seconds`).
 */

export type Block = z.infer<typeof BlockSchema>;
export type BlockSurface = (typeof BLOCK_SURFACES)[number];

type Call = (
  path: string,
  init?: {
    body?: unknown;
    params?: {
      path?: Record<string, string>;
      header?: Record<string, string>;
      query?: Record<string, string>;
    };
  },
) => Promise<{ data?: unknown }>;
/** The verbs these calls use, as `api` has them (tests pass their own). */
export interface SafetyClient {
  GET: Call;
  POST: Call;
  DELETE: Call;
}

export interface BlockCalls {
  /** `POST /v1/blocks`: 201 a new block, 200 the live one when the pair is already blocked. */
  block: (userId: string, surface: BlockSurface) => Promise<Block>;
  /** `DELETE /v1/blocks/{id}`: an Undo before `undo_until`, an unblock after. */
  unblock: (blockId: string) => Promise<void>;
}

export const createBlockCalls = (client: SafetyClient): BlockCalls => ({
  block: async (userId, surface) =>
    parseResponse(
      BlockSchema,
      (await client.POST('/v1/blocks', { body: { blocked_user_id: userId, surface } })).data,
    ),
  unblock: async (blockId) => {
    await client.DELETE('/v1/blocks/{id}', { params: { path: { id: blockId } } });
  },
});

export const blockCalls = createBlockCalls(api as unknown as SafetyClient);

/** A surface a caller named, when it is one the API knows; otherwise null. */
export const blockSurfaceOf = (value: unknown): BlockSurface | null =>
  typeof value === 'string' && (BLOCK_SURFACES as readonly string[]).includes(value)
    ? (value as BlockSurface)
    : null;

// ---- Reports (H3, P-0748, TRX-525) -----------------------------------------------------------

export type ReportContext = (typeof REPORT_CONTEXTS)[number];
export type ReportReason = z.infer<typeof MemberReportReasonOptionSchema>;
export type ReportCreated = z.infer<typeof ReportCreatedSchema>;

/** What H3 sends: about a person (`subject_type` `user`), one of their group messages, or a group. */
export interface PersonReport {
  /** The person, or a group message's sender; null for a group (the API names no member, P-0738). */
  userId: string | null;
  context: ReportContext;
  reasonKey: string;
  details: string | null;
  includeMessages: boolean;
  alsoBlock: boolean;
  /** The caller's own completed `evidence` uploads (P-0749), at most `REPORT_SCREENSHOTS_MAX`. */
  screenshotIds: readonly string[];
  /**
   * What is reported when it is not the person: a group message (P-0868; `userId` is its sender)
   * or a group (P-0869; no `userId`). Absent, the report is about the person (`user`).
   */
  subject?: ReportSubjectRef;
}

/** A reported item other than a person: a group message (D13, P-0868) or a group (D13A, P-0869). */
export interface ReportSubjectRef {
  type: 'group_message' | 'group';
  id: string;
}

/** The subject a caller named, when it is one H3 reports; otherwise null (the person). */
export const reportSubjectOf = (type: unknown, id: unknown): ReportSubjectRef | null =>
  (type === 'group_message' || type === 'group') && typeof id === 'string' && id.length > 0
    ? { type, id }
    : null;

export interface ReportCalls {
  /** `GET /v1/options/report-reasons`: the active reasons, in the catalogue's order. */
  reasons: () => Promise<ReportReason[]>;
  /**
   * `POST /v1/reports` (rule 6: 20 a day). Online only, never queued; the key makes a retry
   * answer the first report.
   */
  report: (report: PersonReport, idempotencyKey: string) => Promise<ReportCreated>;
}

export const REPORT_REASONS_KEY = ['options', 'report-reasons'] as const;

export const createReportCalls = (client: SafetyClient): ReportCalls => ({
  reasons: async () => {
    const page = parseResponse(
      MemberOptionsPageSchema,
      (await client.GET('/v1/options/{type}', { params: { path: { type: 'report-reasons' } } }))
        .data,
    );
    return page.items
      .flatMap((item) => {
        const reason = MemberReportReasonOptionSchema.safeParse(item);
        return reason.success ? [reason.data] : [];
      })
      .sort((a, b) => a.sort - b.sort);
  },
  report: async (report, idempotencyKey) =>
    parseResponse(
      ReportCreatedSchema,
      (
        await client.POST('/v1/reports', {
          params: { header: { 'idempotency-key': idempotencyKey } },
          body: {
            subject_type: report.subject?.type ?? 'user',
            ...(report.subject ? { subject_id: report.subject.id } : {}),
            ...(report.userId ? { reported_user_id: report.userId } : {}),
            context: report.context,
            reason_key: report.reasonKey,
            ...(report.details ? { details: report.details } : {}),
            include_messages: report.includeMessages,
            also_block: report.alsoBlock,
            screenshot_media_ids: [...report.screenshotIds],
          },
        })
      ).data,
    ),
});

export const reportCalls = createReportCalls(api as unknown as SafetyClient);

/** A context a caller named, when it is one the API knows; otherwise null. */
export const reportContextOf = (value: unknown): ReportContext | null =>
  typeof value === 'string' && (REPORT_CONTEXTS as readonly string[]).includes(value)
    ? (value as ReportContext)
    : null;

/** Contexts from a conversation, where "attach the last messages" applies (plan §7, H3 step 2). */
export const CHAT_CONTEXTS: readonly ReportContext[] = ['chat_actions', 'dm_thread'];

/**
 * Waits before each new try while a screenshot is still being checked (409 `media_not_ready`,
 * P-0749): no member route reads an upload's status, so H3 sends again, with the same key.
 */
export const SCREENSHOT_WAITS_MS = [2000, 4000, 8000] as const;

// ---- H5 Blocked & hidden (P-0751, TRX-528) ---------------------------------------------------

export type BlockedPage = z.infer<typeof BlockedMemberPageSchema>;
export type BlockedMember = BlockedPage['items'][number];
export type HiddenPage = z.infer<typeof HiddenMemberPageSchema>;
export type HiddenMember = HiddenPage['items'][number];

export const BLOCKED_KEY = ['me', 'blocked'] as const;
export const HIDDEN_KEY = ['me', 'hidden'] as const;

export interface ListCalls {
  /** `GET /v1/me/blocked`: live blocks the member made, newest first. */
  blocked: (cursor: string | null) => Promise<BlockedPage>;
  /** `GET /v1/me/hidden` (P-0752): people the member hid, newest first. */
  hidden: (cursor: string | null) => Promise<HiddenPage>;
  /** `DELETE /v1/me/hidden/{userId}`: they can show in My Specs again. */
  unhide: (userId: string) => Promise<void>;
}

const pageQuery = (cursor: string | null) => (cursor ? { query: { cursor } } : {});

export const createListCalls = (client: SafetyClient): ListCalls => ({
  blocked: async (cursor) =>
    parseResponse(
      BlockedMemberPageSchema,
      (await client.GET('/v1/me/blocked', { params: pageQuery(cursor) })).data,
    ),
  hidden: async (cursor) =>
    parseResponse(
      HiddenMemberPageSchema,
      (await client.GET('/v1/me/hidden', { params: pageQuery(cursor) })).data,
    ),
  unhide: async (userId) => {
    await client.DELETE('/v1/me/hidden/{userId}', { params: { path: { userId } } });
  },
});

export const listCalls = createListCalls(api as unknown as SafetyClient);

// ---- Blocked from H4, this session (P-0981) ---------------------------------------------------

/**
 * Members blocked here since sign-in, until unblocked (H4's Undo, or H5's Unblock and its Undo).
 * D4, back in focus once H4 closes,
 * goes back to the deck instead of showing its "not available" state (`api-coordinator`, 25 Dec
 * 2026): the member it showed is gone for good, and the pair no longer see each other.
 */
const blockedHere = new Set<string>();
export const noteBlocked = (userId: string) => {
  blockedHere.add(userId);
};
export const noteUnblocked = (userId: string) => {
  blockedHere.delete(userId);
};
export const wasBlockedHere = (userId: string) => blockedHere.has(userId);
/**
 * P-1045 (TRX-821; `api-coordinator`, 26 Dec 2026): what H4 and H3 show about the member, handed
 * over in memory by the screen that opens them, never read from the link. A link can carry any
 * name and `alsoBlock=1`; the sheet ignores both, says "this member" and ticks nothing, so a
 * crafted link cannot name one member while blocking or reporting another.
 */
export interface SheetHandOff {
  name: string | null;
  /** H4's "Block and report": H3 opens with "also block" ticked. */
  alsoBlock?: boolean;
}
const handed = new Map<string, SheetHandOff>();
export const handOffSheet = (userId: string, info: SheetHandOff) => {
  handed.set(userId, info);
};
export const handedSheet = (userId: string | null): SheetHandOff | null =>
  userId ? (handed.get(userId) ?? null) : null;
/**
 * Used once (reviewer, #1039): the sheet reads it when it opens and forgets it, so a link for
 * the same member later in the launch finds nothing handed over.
 */
export const forgetHandedSheet = (userId: string | null) => {
  if (userId) handed.delete(userId);
};
/** H4 and H3: what was handed over when this sheet opened, then forgotten. */
export const useHandedSheet = (userId: string | null): SheetHandOff | null => {
  const [info] = useState(() => handedSheet(userId));
  useEffect(() => {
    forgetHandedSheet(userId);
  }, [userId]);
  return info;
};

/** Sign-out: the next member starts with none. */
export const clearBlockedHere = () => {
  blockedHere.clear();
  handed.clear();
};
