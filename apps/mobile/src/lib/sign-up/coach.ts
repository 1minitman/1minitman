import type { MessageKey } from '@1minitman/i18n';
import { z } from 'zod';
import { defineKey, kv, type Kv } from '../storage/kv';

/**
 * The C8 first-run coach (M-C8 board, MOD-03-MOB-05): four tips over My Specs, once. Whether the
 * member has seen them belongs in `user_settings.coach_tips_done_at`, but no API writes it yet
 * (TRX-144 (5)), so it is kept on the device until one does (GAP-MOD03-101, PLACEHOLDER). The
 * key is cleared on sign-out (1MM-STD-12 §3.5), so the next member on the device sees the tips.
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

export const coachDone = (store: Kv = kv): boolean => store.get(COACH_DONE);
export const markCoachDone = (store: Kv = kv): void => store.set(COACH_DONE, true);
