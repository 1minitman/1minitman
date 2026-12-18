// MOD-05-API-04 (P-0399, TRX-213): pure rules of the non-sanction member actions.

/** `profiles.nickname` CHECK: 2–20 characters. */
export const NICKNAME_MIN = 2;
export const NICKNAME_MAX = 20;

/** Seeded `nickname.hold_days` and `admin.bulk_action_max`, used when the key cannot be read. */
export const DEFAULT_NICKNAME_HOLD_DAYS = 90;
export const DEFAULT_BULK_ACTION_MAX = 50;

/**
 * The nickname a reset gives: the first name, cut to 20 characters [ADM A11]. Null when it is too
 * short to be a nickname (a one-letter first name); the route then refuses.
 */
export const nicknameFromFirstName = (firstName: string): string | null => {
  const nickname = firstName.trim().slice(0, NICKNAME_MAX).trim();
  return nickname.length >= NICKNAME_MIN ? nickname : null;
};

/** The fields whose value differs, in the order given. */
export const changedFields = <T extends Record<string, unknown>>(
  before: T,
  change: Partial<T>,
): (keyof T & string)[] =>
  (Object.keys(change) as (keyof T & string)[]).filter(
    (key) => change[key] !== undefined && change[key] !== before[key],
  );

/** A comp grant must end, and in the future (rule 17). */
export const grantEndsInFuture = (endsAt: string, now: Date): boolean =>
  Date.parse(endsAt) > now.getTime();

/** The member ids of a bulk request, each once, in the order given. */
export const uniqueIds = (ids: readonly string[]): string[] => [...new Set(ids)];
