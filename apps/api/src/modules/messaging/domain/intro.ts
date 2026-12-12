// The 1-Minute Intro's rules for opening it and sending its one message (MOD-08-API-03, P-0446,
// TRX-247; plan §4.3 rules 1–3). Pure. Expiry belongs to the worker's `intro.expire` (TRX-242).

/** The session fields these rules read. */
export interface IntroState {
  user_a: string;
  user_b: string;
  status: string;
  expires_at: Date;
  ends_at: Date | null;
  untimed: boolean;
}

export type Side = 'a' | 'b';

/** The caller's side of the pair, or null for a non-participant (answered 404). */
export const sideOf = (
  session: Pick<IntroState, 'user_a' | 'user_b'>,
  memberId: string,
): Side | null => (session.user_a === memberId ? 'a' : session.user_b === memberId ? 'b' : null);

/**
 * Why opening is refused, or null: decided (409 `already_decided`); expired, or still waiting past
 * the start window (410 `expired`, rule 1). An ended or live intro opens again (safe to repeat).
 */
export const openRefusal = (
  session: IntroState,
  now: Date,
): 'already_decided' | 'expired' | null => {
  if (session.status === 'decided') return 'already_decided';
  if (session.status === 'expired') return 'expired';
  if (session.status === 'waiting' && session.expires_at.getTime() <= now.getTime())
    return 'expired';
  return null;
};

/** Rule 3: the one message goes in while the intro is live and its time has not run out. */
export const messageOpen = (session: IntroState, now: Date): boolean =>
  session.status === 'live' &&
  (session.untimed || (session.ends_at !== null && session.ends_at.getTime() > now.getTime()));

/** The seeded `intro.seconds`, and the column's range (`duration_s` 30–300). */
export const DEFAULT_INTRO_SECONDS = 60;

export const introSeconds = (value: unknown): number =>
  Number.isInteger(value) ? Math.min(300, Math.max(30, value as number)) : DEFAULT_INTRO_SECONDS;

/** A positive whole-number config value, else its seeded default. */
export const configInt = (value: unknown, fallback: number): number =>
  Number.isInteger(value) && (value as number) > 0 ? (value as number) : fallback;

/** Text length as the member sees it: user-perceived characters, not UTF-16 units. */
export const textLength = (text: string): number =>
  [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].length;

/**
 * MF3 (MOD-08-API-04, P-0448, TRX-258): a decision may be made once the intro has ended: `ended`,
 * or still `live` with its time run out (before `intro.expire` closes it), or, untimed, once both
 * intro messages are sent (coordinator). A decided intro takes a repeat (its stored outcome comes
 * back, rule 5).
 */
export const decisionOpen = (session: IntroState, now: Date, bothSent: boolean): boolean =>
  session.status === 'ended' ||
  session.status === 'decided' ||
  (session.status === 'live' &&
    (session.untimed
      ? bothSent
      : session.ends_at !== null && session.ends_at.getTime() <= now.getTime()));

/** A whole-number config value of zero or more (a soft cap of 0 is a real setting), else `fallback`. */
export const configCount = (value: unknown, fallback: number): number =>
  Number.isInteger(value) && (value as number) >= 0 ? (value as number) : fallback;
