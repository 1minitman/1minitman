import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * The flag evaluator of MOD-02 rule 8, as decided in GAP-MOD02-14 (TRX-128). Clients never
 * compute a bucket: they read the evaluated result from `GET /v1/config`.
 */

export const PLATFORMS = ['ios', 'android', 'web'] as const;
export type Platform = (typeof PLATFORMS)[number];
export const MEMBER_ROLES = ['BASIC', 'PENDING_REVIEW', 'ACTIVE', 'CLASSIC', 'SUPER'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

/** One `feature_flags` row as the evaluator needs it [SQL]. */
export interface FlagRow {
  key: string;
  enabled: boolean;
  rolloutPercent: number;
  /** jsonb, parsed by `parseFlagRules`. */
  rules: unknown;
  isKillSwitch: boolean;
}

/** Who is asking. Every field is optional: `GET /v1/config` may be called before sign-in. */
export interface FlagCaller {
  userId?: string;
  platform?: Platform;
  /** ISO 3166-1 alpha-2. */
  country?: string;
  role?: MemberRole;
  /** The app's `MAJOR.MINOR.PATCH`. */
  appVersion?: string;
}

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** `MAJOR.MINOR.PATCH` as three numbers, or null when the text is not that form. */
export const parseVersion = (text: string): [number, number, number] | null => {
  const match = SEMVER.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
};

const compareVersions = (a: readonly number[], b: readonly number[]): number =>
  a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;

const version = z.string().refine((text) => parseVersion(text) !== null);

/**
 * `feature_flags.rules`, the shape of MOD-02 plan §4.4 (GAP-MOD02-14). `{}` targets everyone.
 * An unknown field makes the whole object invalid, so a typo can never widen a flag.
 */
const flagRulesSchema = z
  .object({
    platforms: z.array(z.enum(PLATFORMS)).optional(),
    countries: z.array(z.string().regex(/^[A-Z]{2}$/)).optional(),
    roles: z.array(z.enum(MEMBER_ROLES)).optional(),
    app_version: z.object({ min: version.optional(), max: version.optional() }).strict().optional(),
  })
  .strict();
export type FlagRules = z.infer<typeof flagRulesSchema>;

/** The parsed rules, or null when they are not the §4.4 shape (the flag is then off). */
export const parseFlagRules = (raw: unknown): FlagRules | null => {
  const parsed = flagRulesSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
};

/** Every present field must match (AND). A field the caller does not have never matches. */
export const rulesMatch = (rules: FlagRules, caller: FlagCaller): boolean => {
  if (rules.platforms && !(caller.platform && rules.platforms.includes(caller.platform))) {
    return false;
  }
  if (rules.countries && !(caller.country && rules.countries.includes(caller.country))) {
    return false;
  }
  if (rules.roles && !(caller.role && rules.roles.includes(caller.role))) return false;
  if (rules.app_version) {
    const own = caller.appVersion === undefined ? null : parseVersion(caller.appVersion);
    if (!own) return false;
    const { min, max } = rules.app_version;
    if (min !== undefined && compareVersions(own, parseVersion(min)!) < 0) return false;
    if (max !== undefined && compareVersions(own, parseVersion(max)!) > 0) return false;
  }
  return true;
};

/**
 * The caller's bucket for a flag, 0–99: the first 4 bytes of SHA-256(`<flag_key>:<user_id>`),
 * big-endian, mod 100, with the user id in its canonical lower-case form (TRX-128), so the same
 * member lands in the same bucket however the id was written. Salting by flag means the same
 * members are not first into every rollout.
 */
export const rolloutBucket = (flagKey: string, userId: string): number =>
  createHash('sha256').update(`${flagKey}:${userId.toLowerCase()}`).digest().readUInt32BE(0) % 100;

export type FlagOutcome = { on: boolean; invalidRules?: true };

/**
 * Whether a flag is on for a caller (MOD-02 rule 8, GAP-MOD02-14):
 * 1. A kill switch that is off is off for everyone, overrides included. This departs on purpose
 *    from rule 8's "an override wins", so a tester's override cannot defeat an emergency kill.
 * 2. The member's `feature_flag_overrides` row wins over everything else.
 * 3. Otherwise the flag must be enabled, its rules must parse and match, and the caller's bucket
 *    must be below `rollout_percent`. A caller with no member id is on only at 100.
 */
export const evaluateFlag = (
  flag: FlagRow,
  caller: FlagCaller,
  override: boolean | undefined,
): FlagOutcome => {
  if (flag.isKillSwitch && !flag.enabled) return { on: false };
  if (override !== undefined) return { on: override };
  if (!flag.enabled) return { on: false };
  const rules = parseFlagRules(flag.rules);
  if (!rules) return { on: false, invalidRules: true };
  if (!rulesMatch(rules, caller)) return { on: false };
  if (flag.rolloutPercent >= 100) return { on: true };
  if (flag.rolloutPercent <= 0 || caller.userId === undefined) return { on: false };
  return { on: rolloutBucket(flag.key, caller.userId) < flag.rolloutPercent };
};
