import { DmRequestSchema, RequestAcceptedSchema, RequestsPageSchema } from '@1minitman/contracts';
import { z } from 'zod';
import { api, parseResponse } from './api';

/**
 * Direct Specs and message requests (MOD-08-MOB-06, P-0815): D11 sends a Direct Spec (Gold, up to
 * `direct_specs.per_week` a week, a note of at most `direct_spec.note_max`), H7 lists the requests
 * sent to the member (pending, and the Filtered list where likely spam lands, P-0782), H8 is one
 * request. Accepting opens the conversation (D9 by route). Nothing here is queued offline: a send or
 * an answer fails visibly and is tried again by the member (plan §348).
 */

export type DmRequest = z.infer<typeof DmRequestSchema>;
export type RequestsPage = z.infer<typeof RequestsPageSchema>;
export type InboxRequest = RequestsPage['items'][number];
export type RequestAccepted = z.infer<typeof RequestAcceptedSchema>;
export type RequestList = 'pending' | 'filtered';

export const requestsKey = (list: RequestList) => ['requests', list] as const;
export const REQUESTS_KEY = ['requests'] as const;

/** The socket events after which the requests are read again. */
export const REQUEST_EVENTS = ['request.new', 'request.updated'] as const;

/** `direct_spec.note_max`: the seeded default and the contract's ceiling. */
export const NOTE_MAX_DEFAULT = 200;
export const NoteMaxSchema = z.number().int().min(1).max(200);
/** The entitlement that counts Direct Specs a week; 0 or absent without Gold. */
export const PER_WEEK_KEY = 'direct_specs.per_week';

type Init = {
  params?: {
    path?: Record<string, string>;
    query?: Record<string, string>;
    header?: Record<string, string>;
  };
  body?: unknown;
};
type Call = (path: string, init?: Init) => Promise<{ data?: unknown }>;
export interface RequestsClient {
  GET: Call;
  POST: Call;
}

export interface DirectSpecSend {
  targetId: string;
  note: string;
  /** The same key for every try of one Direct Spec, so a retry is never a second request. */
  idempotencyKey: string;
  /** A reply to one of the member's prompt answers (P-0840). */
  promptAnswerId?: string | null;
}

export interface RequestsCalls {
  send: (spec: DirectSpecSend) => Promise<DmRequest>;
  list: (list: RequestList, cursor?: string | null) => Promise<RequestsPage>;
  /** P-1168: `key` is the action's `Idempotency-Key`, so a retry gets the first answer back. */
  accept: (requestId: string, key?: string) => Promise<RequestAccepted>;
  decline: (requestId: string, key?: string) => Promise<void>;
}

const id = (value: string) => ({ path: { id: value } });
const keyed = (value: string, key?: string) => ({
  ...id(value),
  ...(key ? { header: { 'idempotency-key': key } } : {}),
});

export const createRequestsCalls = (client: RequestsClient): RequestsCalls => ({
  send: async (spec) =>
    parseResponse(
      DmRequestSchema,
      (
        await client.POST('/v1/direct-specs', {
          params: { header: { 'idempotency-key': spec.idempotencyKey } },
          body: {
            target_id: spec.targetId,
            note: spec.note,
            ...(spec.promptAnswerId ? { prompt_answer_id: spec.promptAnswerId } : {}),
          },
        })
      ).data,
    ),
  list: async (list, cursor) =>
    parseResponse(
      RequestsPageSchema,
      (
        await client.GET('/v1/requests', {
          params: { query: { list, ...(cursor ? { cursor } : {}) } },
        })
      ).data,
    ),
  accept: async (requestId, key) =>
    parseResponse(
      RequestAcceptedSchema,
      (await client.POST('/v1/requests/{id}/accept', { params: keyed(requestId, key) })).data,
    ),
  decline: async (requestId, key) => {
    await client.POST('/v1/requests/{id}/decline', { params: keyed(requestId, key) });
  },
});

export const requestsCalls = createRequestsCalls(api as unknown as RequestsClient);

/** Whole days left before a request expires (rounded up), never below 0. */
export const daysLeft = (expiresAt: string, now: number): number =>
  Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 86_400_000));

/** The weekly Direct Spec allowance from the entitlements: a positive whole number, else null. */
export const perWeek = (entitlements: Record<string, unknown> | undefined): number | null => {
  const value = entitlements?.[PER_WEEK_KEY];
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
};
