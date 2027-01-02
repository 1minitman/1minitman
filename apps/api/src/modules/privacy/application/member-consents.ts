import type { SensitiveConsentKind } from '@1minitman/contracts';
import { DEFAULT_MEMBER_STATUSES, statusRefusal } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import {
  askedSwitches,
  MARKETING_CONSENT_KIND,
  SENSITIVE_CONSENT_KINDS,
  slaDays,
  switchStep,
  type ConsentAction,
} from '../domain/consents';
import type { HistoryQuery, MemberConsentStore } from './ports';

/*
 * `GET /v1/me/consents` and `PUT /v1/me/privacy/sensitive` (MOD-16-API-02; plan rules 9 and 10;
 * TRX-377). No logger is taken on purpose: nothing here may write a log line about a member's
 * sensitive consent, and no answer is ever read (coordinator, 15 Dec 2026).
 */

export interface MemberConsentsDeps {
  store: MemberConsentStore;
  /**
   * The Privacy Policy version served in a locale (MOD-03's legal read, English fallback,
   * GAP-MOD03-60), which a switch's row records (GAP-MOD16-25); null when none is served.
   */
  privacyVersion: (locale: string) => Promise<string | null>;
}

export interface SensitiveSwitches {
  genotype?: boolean;
  faith?: boolean;
}

export interface SensitiveState {
  granted: boolean;
  erase_by: string | null;
}

export type SensitiveStates = Record<SensitiveConsentKind, SensitiveState>;

/**
 * The Privacy Policy version from MOD-03's legal read (`readLegal`: the version served in the
 * locale, else English; outside production a draft stands in while none is published). Nothing
 * served is null; any other failure is passed on.
 */
export const privacyVersionFrom =
  (readLegal: (kind: string, locale: string) => Promise<{ version: string }>) =>
  async (locale: string): Promise<string | null> => {
    try {
      return (await readLegal('privacy', locale)).version;
    } catch (error) {
      if (error instanceof ProblemError && error.code === 'not_found') return null;
      throw error;
    }
  };

export const createMemberConsents = (deps: MemberConsentsDeps) => {
  const read = (memberId: string, query: HistoryQuery) => deps.store.read(memberId, query);

  /**
   * Rule 10: each switch that changes writes one append-only row; a withdrawal also opens one
   * `erase_sensitive` request for the kind unless one is already open (GAP-MOD16-27). One
   * transaction with the member's row locked, so two devices cannot both write.
   */
  const setSensitive = async (
    memberId: string,
    switches: SensitiveSwitches,
    origin: { ip: string | null; userAgent: string | null },
  ): Promise<SensitiveStates> => {
    const asked = askedSwitches(switches);
    if (asked.length === 0) {
      throw new ProblemError('validation', {
        errors: [{ path: '', code: 'required', message: 'Name genotype, faith or both' }],
      });
    }
    const locale = await deps.store.locale(memberId);
    if (locale === null) throw new ProblemError('unauthenticated');
    const version = await deps.privacyVersion(locale);
    if (!version) throw new ProblemError('dependency_unavailable');
    const days = slaDays(await deps.store.eraseSlaDays());
    if (days === null) throw new ProblemError('dependency_unavailable');

    return deps.store.inTransaction(memberId, async (tx) => {
      if (!(await tx.lockAccount())) throw new ProblemError('unauthenticated');
      const current = await tx.currentSensitive();
      const state: Partial<Record<SensitiveConsentKind, ConsentAction>> = { ...current };
      const erasures = await tx.openErasures();
      for (const { kind, wanted } of asked) {
        const step = switchStep(wanted, current[kind]);
        if (step === 'none') continue;
        const action: ConsentAction = step === 'grant' ? 'granted' : 'withdrawn';
        await tx.insertConsent({ kind, action, version, ...origin });
        state[kind] = action;
        if (step === 'withdraw' && !erasures[kind]) {
          erasures[kind] = await tx.openErasure(kind, days);
        }
      }
      const states = {} as SensitiveStates;
      for (const kind of SENSITIVE_CONSENT_KINDS) {
        states[kind] = {
          granted: state[kind] === 'granted',
          erase_by: erasures[kind]?.toISOString() ?? null,
        };
      }
      return states;
    });
  };

  /**
   * LG6's marketing switch (P-1485, GAP-MOD16-73): one append-only row when the switch changes,
   * in one transaction with the member's row locked. A withdrawal is never refused by the
   * account's status (coordinator, 2 Jan 2027); a grant needs an active or restricted account,
   * and any other gets the default guard's answer for its status. Delivery re-reads the newest
   * row before each marketing send (P-1487), so a withdrawal holds what is already queued.
   */
  const setMarketing = async (
    memberId: string,
    wanted: boolean,
    origin: { ip: string | null; userAgent: string | null },
  ): Promise<{ granted: boolean }> => {
    const locale = await deps.store.locale(memberId);
    if (locale === null) throw new ProblemError('unauthenticated');
    const version = await deps.privacyVersion(locale);
    if (!version) throw new ProblemError('dependency_unavailable');

    return deps.store.inTransaction(memberId, async (tx) => {
      const account = await tx.lockAccount();
      if (!account) throw new ProblemError('unauthenticated');
      const current = await tx.currentMarketing();
      const step = switchStep(wanted, current);
      if (step === 'none') return { granted: current === 'granted' };
      if (step === 'grant' && !DEFAULT_MEMBER_STATUSES.includes(account.status)) {
        throw new ProblemError(statusRefusal(account.status));
      }
      const action: ConsentAction = step === 'grant' ? 'granted' : 'withdrawn';
      await tx.insertConsent({ kind: MARKETING_CONSENT_KIND, action, version, ...origin });
      return { granted: action === 'granted' };
    });
  };

  return { read, setSensitive, setMarketing };
};

export type MemberConsents = ReturnType<typeof createMemberConsents>;
