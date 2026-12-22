import {
  MEMBER_ROLE_VALUES,
  MemberMessageEffectOptionSchema,
  MemberOptionsPageSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';

/**
 * Message effects (MOD-08, P-0836): the catalogue admins keep (`GET /v1/options/message-effects`,
 * A24), sent with a message as `effect_key` with `chat.message_effects` (Premium and Gold) and a
 * row whose `min_role` the sender meets (rule 11). The animations are drawn on the device, keyed by
 * the row's `animation_ref` (the plan's `lottie/<key>`; TRX-610): a ref the app does not know shows
 * only the static tag.
 */

export type MessageEffect = z.infer<typeof MemberMessageEffectOptionSchema>;
export type MemberRole = (typeof MEMBER_ROLE_VALUES)[number];

export const EFFECTS_KEY = ['options', 'message-effects'] as const;
/** The entitlement that lets a member send effects. */
export const EFFECTS_ENTITLEMENT = 'chat.message_effects';

/** The refs drawn on the device (P-0836); anything else is shown as its tag only. */
export const ANIMATED_REFS = [
  'lottie/confetti',
  'lottie/hearts',
  'lottie/wink',
  'lottie/spotlight',
] as const;
export type AnimatedRef = (typeof ANIMATED_REFS)[number];
export const isAnimatedRef = (ref: string): ref is AnimatedRef =>
  (ANIMATED_REFS as readonly string[]).includes(ref);

type Call = (
  path: string,
  init: { params: { path: { type: string }; query?: Record<string, string> } },
) => Promise<{ data?: unknown }>;
export interface EffectsClient {
  GET: Call;
}

export interface EffectsCalls {
  /** Every active effect, all pages, in the catalogue's order (rows of another option type are skipped). */
  list: () => Promise<MessageEffect[]>;
}

export const createEffectsCalls = (client: EffectsClient): EffectsCalls => ({
  list: async () => {
    const effects: MessageEffect[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page: z.infer<typeof MemberOptionsPageSchema> = parseResponse(
        MemberOptionsPageSchema,
        (
          await client.GET('/v1/options/{type}', {
            params: {
              path: { type: 'message-effects' },
              ...(cursor ? { query: { cursor } } : {}),
            },
          })
        ).data,
      );
      for (const item of page.items) {
        const effect = MemberMessageEffectOptionSchema.safeParse(item);
        if (effect.success) effects.push(effect.data);
      }
      if (!page.has_more || !page.next_cursor) return effects;
      cursor = page.next_cursor;
    }
  },
});

export const effectsCalls = createEffectsCalls(api as unknown as EffectsClient);

/** Whether `role` is at least `min` in the roles' order (BASIC … SUPER). */
export const roleMeets = (role: MemberRole, min: MemberRole) =>
  MEMBER_ROLE_VALUES.indexOf(role) >= MEMBER_ROLE_VALUES.indexOf(min);

/**
 * The effects the member may send: none without the entitlement, else the rows their role meets.
 * Rows above their role are not shown at all (no lock, no upsell; coordinator, 22 Dec 2026).
 */
export const sendableEffects = (
  effects: readonly MessageEffect[],
  role: MemberRole | null,
  entitled: boolean,
): MessageEffect[] =>
  entitled && role ? effects.filter((effect) => roleMeets(role, effect.min_role)) : [];
