import { counted, t } from './i18n';
import { problemMessage, type ApiProblem } from './problem';

/**
 * The sign-in rules of the web app that need no page (MOD-03-WEB-01a): which words a refusal
 * shows, how long a pause or a code lasts, and where a signed-in member lands. The copy comes
 * from the mobile boards L1, L1·E, X1, L2 and L3 (GAP-MOD03-82); wording with no board is
 * provisional (GAP-MOD03-83).
 */

export type CodeChannel = 'email' | 'sms' | 'whatsapp' | 'voice';
export type AccountStatus =
  'onboarding' | 'active' | 'restricted' | 'suspended' | 'banned' | 'deletion_pending' | 'deleted';

const CHANNEL_LABEL = {
  email: 'auth.channel.email',
  sms: 'auth.channel.sms',
  whatsapp: 'auth.channel.whatsapp',
  voice: 'auth.channel.voice',
} as const;

export const channelLabel = (channel: CodeChannel) => t(CHANNEL_LABEL[channel]);

/** Whole minutes from `now` until `iso`, at least 1: a pause or a code never shows "0". */
export const minutesUntil = (iso: string, now: number) =>
  Math.max(1, Math.ceil((new Date(iso).getTime() - now) / 60_000));

/** "14:59" from milliseconds left; never below "0:00". */
export const clock = (ms: number) => {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/** L3's opening line: the board's words for a text message, the general form for the rest. */
export const codeSentText = (
  channel: CodeChannel,
  destination: string,
  expiresAt: string,
  now: number,
) => {
  const minutes = minutesUntil(expiresAt, now);
  return counted(channel === 'sms' ? 'auth.enterCode.sentSms' : 'auth.enterCode.sent', minutes, {
    destination,
    minutes,
  });
};

/** The words for a refused password (L1·E) or a refusal the sign-in form has no words for. */
export const signInMessage = (problem: ApiProblem) =>
  problem.reason === 'invalid_credentials'
    ? t('auth.signIn.wrongPassword')
    : problemMessage(problem);

/** The words for a refused code (L3); the board's count of tries is for a text message. */
export const codeMessage = (problem: ApiProblem, channel: CodeChannel) =>
  problem.reason === 'code_wrong' && channel === 'sms' && problem.triesLeft !== undefined
    ? counted('auth.enterCode.wrongSms', problem.triesLeft, { count: problem.triesLeft })
    : problemMessage(problem);

/**
 * Where a signed-in member lands. The web app is billing only (OD-15), and billing is not built
 * yet: every status sees the same page, and a status other than active or restricted also sees
 * where to read it (GAP-MOD03-83, provisional).
 */
export const needsAccountStatusNote = (status: AccountStatus) =>
  status !== 'active' && status !== 'restricted';

/** A code is six digits (L3); spaces and dashes a person pastes are dropped. */
export const cleanCode = (typed: string) => typed.replace(/[\s-]/g, '').slice(0, 6);
export const isCompleteCode = (code: string) => /^\d{6}$/.test(code);
