import { SENSITIVE_CONSENT_KINDS, type SensitiveConsentKind } from '@1minitman/contracts';

/*
 * The consent ledger read side and sensitive-data withdrawal (MOD-16-API-02; MOD-16 plan §4.3
 * rules 9 and 10; TRX-377; GAP-MOD16-25 to GAP-MOD16-30). Pure rules only.
 *
 * Coordinator rulings, 15 Dec 2026: genotype and faith answers are special-category data. They
 * are never logged, audited or put in an error; only the member reads them (MOD-04's own read);
 * `sensitive.erase` (MOD-16-WRK-02) erases them by the date stated here; A36 shows consent state
 * only. Nothing in this module reads `profile_answers` at all.
 */

export { SENSITIVE_CONSENT_KINDS, type SensitiveConsentKind };

/** The LG6 screen code recorded on a switch's consent row (GAP-MOD16-25). */
export const SENSITIVE_SCREEN_CODE = 'LG6';

/** The kind LG6's marketing switch writes (P-1485, GAP-MOD16-73); it opens no erasure. */
export const MARKETING_CONSENT_KIND = 'marketing';

/** `privacy_request_t` value a withdrawal opens (rule 10). */
export const ERASE_SENSITIVE_REQUEST = 'erase_sensitive';

/** The remote-config key that sets its due date (`privacy.sla_days.<kind>`, rule 21, [OD-38]). */
export const ERASE_SENSITIVE_SLA_KEY = 'privacy.sla_days.erase_sensitive';

/**
 * The key has no `min_value` or `max_value` [SQL]; these only refuse a value no due date could
 * have (as MOD-03's day settings do): outside them the API answers 503, never a default.
 */
export const SLA_DAYS_MIN = 1;
export const SLA_DAYS_MAX = 3650;

export type ConsentAction = 'granted' | 'withdrawn';

/** What one switch asks for, against the member's current state of the kind. */
export type SwitchStep = 'grant' | 'withdraw' | 'none';

/**
 * Rule 10 and GAP-MOD16-26: `true` grants unless the newest row already grants; `false`
 * withdraws only a current grant (no consent, or one already withdrawn, has nothing to
 * withdraw). A switch already in the state asked writes nothing.
 */
export const switchStep = (wanted: boolean, current: ConsentAction | undefined): SwitchStep => {
  const granted = current === 'granted';
  if (wanted === granted) return 'none';
  return wanted ? 'grant' : 'withdraw';
};

/** The switches named in a request, in a fixed order. */
export const askedSwitches = (input: Partial<Record<SensitiveConsentKind, boolean>>) =>
  SENSITIVE_CONSENT_KINDS.flatMap((kind) =>
    input[kind] === undefined ? [] : [{ kind, wanted: input[kind] }],
  );

export const isSensitiveKind = (kind: string): kind is SensitiveConsentKind =>
  (SENSITIVE_CONSENT_KINDS as readonly string[]).includes(kind);

/** An SLA value as stored (JSON): a whole number of days in bounds, else null (refused). */
export const slaDays = (value: unknown): number | null =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= SLA_DAYS_MIN &&
  value <= SLA_DAYS_MAX
    ? value
    : null;
