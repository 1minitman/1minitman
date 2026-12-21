import { CodeSentSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';
import type { SignedClient } from './auth/security';
import { isAppError } from './errors';

/**
 * Re-authentication (rule 25): the password, or a code e-mailed by `reauth/start`, opens a
 * 5-minute window for sensitive calls. A suspended or banned member may re-authenticate, for the
 * data export (GAP-MOD03-113, P-0727). Nothing here keeps the password.
 */

export type CodeSent = z.infer<typeof CodeSentSchema>;

export interface ReauthCalls {
  start: () => Promise<CodeSent>;
  password: (password: string) => Promise<void>;
  code: (code: string) => Promise<void>;
}

export const createReauthCalls = (client: SignedClient): ReauthCalls => ({
  start: async () =>
    parseResponse(CodeSentSchema, (await client.POST('/v1/auth/reauth/start', {})).data),
  password: async (password) => {
    await client.POST('/v1/auth/reauth', { body: { password } });
  },
  code: async (code) => {
    await client.POST('/v1/auth/reauth', { body: { code: code.trim() } });
  },
});

export const reauthCalls = createReauthCalls(api as unknown as SignedClient);

/** Whether a refusal asks for a re-authentication first. */
export const needsReauth = (thrown: unknown) =>
  isAppError(thrown) && thrown.reason === 'reauth_required';
