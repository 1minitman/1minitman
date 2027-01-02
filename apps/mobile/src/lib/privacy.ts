import {
  MyConsentsSchema,
  SensitiveConsentsSchema,
  type SensitiveConsentKind,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';

/**
 * LG6's calls (MOD-16-MOB-02, P-1439): the member's consents (the current state per kind and one
 * page of the history, newest first) and the sensitive-data switches, genotype and faith
 * (`PUT /v1/me/privacy/sensitive`: `true` grants, `false` withdraws; the server stamps the
 * document version, coordinator 2 Jan 2027). The export is `lib/data-export.ts`, shared with H6.
 */

export type MyConsents = z.infer<typeof MyConsentsSchema>;
export type SensitiveConsents = z.infer<typeof SensitiveConsentsSchema>;
export type { SensitiveConsentKind };

export const CONSENTS_KEY = ['me', 'consents'] as const;

type Call = (
  path: string,
  init?: { params?: { query?: Record<string, string> }; body?: unknown },
) => Promise<{ data?: unknown }>;
/** The verbs these calls use, as `api` has them (tests pass their own). */
export interface PrivacyClient {
  GET: Call;
  PUT: Call;
}

export const createPrivacyCalls = (client: PrivacyClient) => ({
  consents: async (cursor?: string): Promise<MyConsents> =>
    parseResponse(
      MyConsentsSchema,
      (await client.GET('/v1/me/consents', { params: { query: cursor ? { cursor } : {} } })).data,
    ),
  setSensitive: async (kind: SensitiveConsentKind, granted: boolean): Promise<SensitiveConsents> =>
    parseResponse(
      SensitiveConsentsSchema,
      (await client.PUT('/v1/me/privacy/sensitive', { body: { [kind]: granted } })).data,
    ),
});

export const privacyCalls = createPrivacyCalls(api as unknown as PrivacyClient);
