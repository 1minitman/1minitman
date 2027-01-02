import { AccountStandingSchema, AppealSchema } from '@1minitman/contracts';
import { z } from 'zod';
import { api, parseResponse } from './api';
import type { SignedClient } from './auth/security';
import { defineKey, kv } from './storage/kv';
import { dateLocale } from '@/lib/format';

/**
 * The member's own standing (MOD-05-MOB-01, P-0715, TRX-495): `GET /v1/me/account-status` for H6
 * (suspended, banned) and AS1 (restricted), and `POST /v1/appeals`. Suspended and banned members
 * reach both in a limited session (TRX-005). Refusals arrive as `AppError`.
 */

export type Standing = z.infer<typeof AccountStandingSchema>;
export type Appeal = z.infer<typeof AppealSchema>;

export const STANDING_KEY = ['me', 'account-status'] as const;

export interface StandingCalls {
  read: () => Promise<Standing>;
  /** P-1168: `key` is the appeal's `Idempotency-Key`, so a retry gets the first appeal back. */
  appeal: (restrictionId: string, text: string, key?: string) => Promise<Appeal>;
  /** P-1437 (GAP-MOD09-03): the appeal of a warning, by its moderation action. */
  appealWarning: (actionId: string, text: string, key?: string) => Promise<Appeal>;
}

export const createStandingCalls = (client: SignedClient): StandingCalls => ({
  read: async () =>
    parseResponse(AccountStandingSchema, (await client.GET('/v1/me/account-status')).data),
  appeal: async (restrictionId, text, key) =>
    parseResponse(
      AppealSchema,
      (
        await client.POST('/v1/appeals', {
          ...(key ? { params: { header: { 'idempotency-key': key } } } : {}),
          body: { restriction_id: restrictionId, text },
        })
      ).data,
    ),
  appealWarning: async (actionId, text, key) =>
    parseResponse(
      AppealSchema,
      (
        await client.POST('/v1/appeals', {
          ...(key ? { params: { header: { 'idempotency-key': key } } } : {}),
          body: { moderation_action_id: actionId, text },
        })
      ).data,
    ),
});

/** A warning on the member's account (P-1437): one of `warnings` in the account status. */
export type Warning = Standing['warnings'][number];

/** The warnings the member can still appeal and has not: the banner's and AS1's cue. */
export const openWarnings = (standing: Standing | undefined) =>
  (standing?.warnings ?? []).filter((warning) => warning.can_appeal && !warning.appeal);

export const standingCalls = createStandingCalls(api as unknown as SignedClient);

/** The appeal text's bounds: the contract's (`AppealTextSchema`, 1–1500 code points). */
export const APPEAL_MAX = 1500;

/** Code points, as the API counts them (`boundedText`). */
export const codePoints = (text: string) => Array.from(text).length;

/** Whether `text` may be sent: something after trimming, at most the contract's maximum. */
export const appealSendable = (text: string) =>
  text.trim().length > 0 && codePoints(text) <= APPEAL_MAX;

/** Whether the window to appeal is still open, by the server's flag and its deadline. */
export const canAppealNow = (standing: Standing, now: number) =>
  standing.can_appeal &&
  standing.restriction !== null &&
  (standing.appeal_until === null || Date.parse(standing.appeal_until) > now);

/**
 * AS1 opens once on its own for each restriction (MOD-05 plan §7): the ids it has opened for.
 * Member data, so cleared at sign-out with everything else.
 */
const SeenSchema = z.array(z.string()).max(50);
export const AS1_SEEN_KEY = defineKey('as1.seen.v1', SeenSchema, []);

export const as1Seen = (restrictionId: string) => kv.get(AS1_SEEN_KEY).includes(restrictionId);

export const markAs1Seen = (restrictionId: string) => {
  const seen = kv.get(AS1_SEEN_KEY).filter((id) => id !== restrictionId);
  kv.set(AS1_SEEN_KEY, [...seen, restrictionId].slice(-50));
};

/** The mailbox to write to about data: a privacy contact when config has one, else help. */
export const dataContactOf = (contacts: Record<string, string> | null): string | null =>
  contacts?.privacy ?? contacts?.help ?? null;

/** "28 December 2026": when a temporary sanction ends, in the member's language. */
export const endDateOf = (iso: string, locale: string): string =>
  new Intl.DateTimeFormat(dateLocale(locale), {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(iso));
