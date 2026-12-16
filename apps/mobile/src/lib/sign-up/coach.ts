import { MemberSettingsSchema } from '@1minitman/contracts';
import type { MessageKey } from '@1minitman/i18n';
import { z } from 'zod';
import { api, parseResponse } from '../api';
import { defineKey, kv, type Kv } from '../storage/kv';

/**
 * The C8 first-run coach (M-C8 board, MOD-03-MOB-05): four tips over My Specs, once per member.
 * Whether the member has seen them is `user_settings.coach_tips_done_at` (TRX-196): read with
 * `GET /v1/me/settings`, recorded with `PUT /v1/me/settings` `{ coach_tips_done: true }`, so a
 * member who finished the tips on one device does not see them on another (closes GAP-MOD03-101).
 * The device key is only a cache of "done", so the tips never flash back while the read is on its
 * way; it is cleared on sign-out (1MM-STD-12 §3.5), so the next member on the device asks again.
 */
export const COACH_DONE = defineKey('coach.tipsDone', z.boolean(), false);

export interface CoachTip {
  key: 'specs' | 'like' | 'somewhat' | 'pass';
  title: MessageKey;
  body: MessageKey;
}

export const COACH_TIPS: readonly CoachTip[] = [
  { key: 'specs', title: 'auth.coach.specs.title', body: 'auth.coach.specs.body' },
  { key: 'like', title: 'auth.coach.like.title', body: 'auth.coach.like.body' },
  { key: 'somewhat', title: 'auth.coach.somewhat.title', body: 'auth.coach.somewhat.body' },
  { key: 'pass', title: 'auth.coach.pass.title', body: 'auth.coach.pass.body' },
];

/** Done on this device (the cache). */
export const coachDone = (store: Kv = kv): boolean => store.get(COACH_DONE);
export const markCoachDone = (store: Kv = kv): void => store.set(COACH_DONE, true);

/** Done for the member, as the API has it; a yes is cached on the device. */
export const loadCoachDone = async (store: Kv = kv): Promise<boolean> => {
  const { data } = await api.GET('/v1/me/settings');
  const done = parseResponse(MemberSettingsSchema, data).coach_tips_done_at !== null;
  if (done) markCoachDone(store);
  return done;
};

/** Finished or skipped: cached at once, then recorded for the member. */
export const saveCoachDone = async (store: Kv = kv): Promise<void> => {
  markCoachDone(store);
  await api.PUT('/v1/me/settings', { body: { coach_tips_done: true } });
};
