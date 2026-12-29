import {
  IntroDecisionResultSchema,
  IntroMessageSchema,
  IntroSessionSchema,
  IntroSkipResultSchema,
} from '@1minitman/contracts';
import { useFocusEffect } from 'expo-router';
import { useCallback, useRef } from 'react';
import { z } from 'zod';
import { api, parseResponse } from './api';

/**
 * The 1-Minute Intro on mobile (MOD-08-MOB-02, P-0812): D6 (text only; MF2's voice note is
 * P-0817), MF3 Keep talking or Move on, and D5's Skip intro. There is no read of a session: the
 * open call is safe to repeat and answers with the session, so it is the read. The screens open it
 * again on focus and on resume (GAP-MOD08-59: no frame withdraws a stale `expired`) and on the
 * session's own socket events.
 */

export type IntroSession = z.infer<typeof IntroSessionSchema>;
export type IntroMessage = z.infer<typeof IntroMessageSchema>;
export type IntroDecisionResult = z.infer<typeof IntroDecisionResultSchema>;
export type IntroSkipResult = z.infer<typeof IntroSkipResultSchema>;
export type IntroDecision = 'keep' | 'move_on';

export const introKey = (sessionId: string) => ['intro', 'session', sessionId] as const;

/** The socket events about one session; each carries `intro_session_id`. */
export const INTRO_EVENTS = ['intro.opened', 'intro.started', 'intro.ended', 'intro.decided'];

/** `intro.voice_max_seconds`: the seeded default (range 5–20). */
export const INTRO_VOICE_MAX_DEFAULT = 20;
export const IntroVoiceMaxSchema = z.number().int().min(5).max(20);

/** `intro.text_max_chars`: the admin cap's documented default (range 1–1,000). */
export const INTRO_TEXT_MAX_DEFAULT = 280;
/** With reduced motion the ring steps every 10 s (`motion.duration.reduced-step`). */
export const RING_STEP_S = 10;
/** The `double-soft` haptic plays once at 10 s left. */
export const RING_WARN_S = 10;

type Call = (
  path: string,
  init: { params: { path: { id: string }; header?: Record<string, string> }; body?: unknown },
) => Promise<{ data?: unknown }>;
export interface IntrosClient {
  POST: Call;
}

export interface IntroCalls {
  open: (sessionId: string) => Promise<IntroSession>;
  /** P-1168: `key` is the action's `Idempotency-Key`, so a retry gets the first answer back. */
  sendText: (sessionId: string, body: string, key?: string) => Promise<IntroMessage>;
  /** MF2 (P-0863): one uploaded `voice_intro` note. */
  sendVoice: (sessionId: string, mediaId: string, key?: string) => Promise<IntroMessage>;
  decide: (
    sessionId: string,
    decision: IntroDecision,
    key?: string,
  ) => Promise<IntroDecisionResult>;
  skip: (sessionId: string, key?: string) => Promise<IntroSkipResult>;
}

const at = (id: string, key?: string) => ({
  params: { path: { id }, ...(key ? { header: { 'idempotency-key': key } } : {}) },
});

export const createIntroCalls = (client: IntrosClient): IntroCalls => ({
  open: async (id) =>
    parseResponse(IntroSessionSchema, (await client.POST('/v1/intros/{id}/open', at(id))).data),
  sendText: async (id, body, key) =>
    parseResponse(
      IntroMessageSchema,
      (
        await client.POST('/v1/intros/{id}/message', {
          ...at(id, key),
          body: { kind: 'text', body },
        })
      ).data,
    ),
  sendVoice: async (id, mediaId, key) =>
    parseResponse(
      IntroMessageSchema,
      (
        await client.POST('/v1/intros/{id}/message', {
          ...at(id, key),
          body: { kind: 'voice', media_id: mediaId },
        })
      ).data,
    ),
  decide: async (id, decision, key) =>
    parseResponse(
      IntroDecisionResultSchema,
      (await client.POST('/v1/intros/{id}/decision', { ...at(id, key), body: { decision } })).data,
    ),
  skip: async (id, key) =>
    parseResponse(
      IntroSkipResultSchema,
      (await client.POST('/v1/intros/{id}/skip', at(id, key))).data,
    ),
});

export const introCalls = createIntroCalls(api as unknown as IntrosClient);

/** Whole seconds left until `endsAt`, never below 0; null when there is no end (untimed, waiting). */
export const secondsLeft = (endsAt: string | null, now: number): number | null =>
  endsAt === null ? null : Math.max(0, Math.ceil((Date.parse(endsAt) - now) / 1000));

/**
 * How much of the ring is left, 0 to 1. With reduced motion it moves in 10 s steps (rounded up,
 * so it is full until the first step has passed) instead of every second.
 */
export const ringShare = (left: number, durationS: number, still: boolean): number => {
  const shown = still ? Math.ceil(left / RING_STEP_S) * RING_STEP_S : left;
  return Math.min(1, Math.max(0, shown / durationS));
};

/** Minutes and seconds, `m:ss`, for the time remaining as text. */
export const clock = (seconds: number): string =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/**
 * The session's message from each side (at most one each, rule 3), told apart by the other
 * member's id from the match card.
 */
export const introMessages = (
  session: IntroSession,
  otherUserId: string,
): { mine: IntroMessage | null; theirs: IntroMessage | null } => ({
  mine: session.messages.find((message) => message.sender_id !== otherUserId) ?? null,
  theirs: session.messages.find((message) => message.sender_id === otherUserId) ?? null,
});

/**
 * Calls `refetch` when the screen comes back into focus (not on its first focus: the query has
 * just read). Resume is the query client's own (`watchAppFocus`).
 */
export const useRefetchOnFocus = (refetch: () => unknown) => {
  const first = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (first.current) {
        first.current = false;
        return;
      }
      void refetch();
    }, [refetch]),
  );
};
