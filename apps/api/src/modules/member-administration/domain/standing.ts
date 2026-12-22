import type {
  ACCOUNT_STATUS_ACTIONS,
  ACCOUNT_STATUSES,
  RESTRICTION_KINDS,
} from '@1minitman/contracts';

// MOD-05-API-07 (P-0394, TRX-209): the member's standing and the appeal rules (MOD-05 plan §4.1,
// rule 19; TRX-005). Pure: no clock, database or framework.

export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];
export type RestrictionKind = (typeof RESTRICTION_KINDS)[number];
export type StandingAction = (typeof ACCOUNT_STATUS_ACTIONS)[number];

const DAY_MS = 86_400_000;

/** Seeded `appeals.window_days` and `appeals.sla_hours` ([SQL] remote_config; OD-28, A11). */
export const DEFAULT_APPEAL_WINDOW_DAYS = 30;
export const DEFAULT_APPEAL_SLA_HOURS = 48;
/** Seeded `appeals.restricted_text_max`: AS1's limit for an appeal of a restriction (MOD-05-DB-01). */
export const DEFAULT_RESTRICTED_APPEAL_TEXT_MAX = 600;

const SEVERITY: Record<RestrictionKind, number> = { banned: 3, suspended: 2, restricted: 1 };

/** The most severe of several live sanctions; the newest wins a tie. */
export const mostSevere = <T extends { kind: RestrictionKind; created_at: string }>(
  rows: readonly T[],
): T | null =>
  [...rows].sort(
    (a, b) =>
      SEVERITY[b.kind] - SEVERITY[a.kind] || Date.parse(b.created_at) - Date.parse(a.created_at),
  )[0] ?? null;

/** A whole number of at least 1 from a remote-config value, or the seeded fallback. */
export const positiveInt = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : fallback;

/** The last moment an appeal of a sanction made at `createdAt` is accepted. */
export const appealUntil = (createdAt: string, windowDays: number): Date =>
  new Date(Date.parse(createdAt) + windowDays * DAY_MS);

export const appealWindowOpen = (createdAt: string, windowDays: number, now: Date): boolean =>
  now.getTime() < appealUntil(createdAt, windowDays).getTime();

/**
 * What H6, AS1 and AS2 offer (GAP-MOD05-02's allow-list): suspended and banned members can
 * download their data, get help and sign out; a restricted member gets help; active and restricted
 * members may delete their account (AS2, P-0801; GAP-MOD16-33: `POST /v1/me/deletion` takes only
 * those two, the others ask through a privacy request); `appeal` leads when allowed.
 */
export const actionsFor = (status: AccountStatus, canAppeal: boolean): StandingAction[] => {
  const base: StandingAction[] =
    status === 'suspended' || status === 'banned'
      ? ['export', 'help', 'sign_out']
      : status === 'restricted'
        ? ['help', 'delete']
        : status === 'active'
          ? ['delete']
          : [];
  return canAppeal ? ['appeal', ...base] : base;
};
