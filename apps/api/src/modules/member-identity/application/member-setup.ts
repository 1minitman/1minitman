import type { FieldCode } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import type { AbuseRuleEvaluator } from './abuse-rules';
import {
  actionAllowed,
  blockedNameCode,
  consentStep,
  DOCUMENT_CONSENTS,
  LEGAL_FALLBACK_LOCALE,
  marketVerdict,
  MEMBER_SETUP_CONSENT_KINDS,
  NICKNAME_MAX,
  NICKNAME_MIN,
  SIGNUP_CONSENT_KINDS,
  VERSION_FROM,
  type MarketStatus,
  type MemberSetupConsentKind,
} from '../domain/member-setup';
import { nicknameHasContactDetails, normaliseName } from '../domain/onboarding';

/**
 * Nickname (E4, G2, AP2), location (C6, OB3), consents (C5, C6) and the legal read (C5, A5):
 * MOD-03-API-03c, TRX-160. The routes check `users.status` themselves (GAP-MOD03-49, -54).
 */

export interface SetupAccount {
  status: string;
  step: number;
  locale: string;
  hasProfile: boolean;
  nickname: string | null;
  nicknameChangedAt: Date | null;
}

export interface City {
  id: number;
  name: string;
  country: string;
  timezone: string;
  marketStatus: MarketStatus | null;
}

export type LocationInput =
  | {
      source: 'gps';
      latitude: number;
      longitude: number;
      preciseOk: boolean;
      inviteCode: string | null;
    }
  | { source: 'city'; cityId: number; inviteCode: string | null };

export interface ConsentRecord {
  kind: MemberSetupConsentKind;
  action: 'granted' | 'withdrawn';
  documentId: string | null;
  version: string;
  screenCode: string;
  textHash: string | null;
  ip: string | null;
  userAgent: string | null;
}

/** One member transaction with the `users` row locked. */
export interface SetupTx {
  account(): Promise<SetupAccount | null>;
  /** Another member holds the name in `nickname_history` (case ignored). */
  heldByOther(nickname: string): Promise<boolean>;
  /** Before C4 (GAP-MOD03-53): the nickname waits in the draft, marked as chosen (TRX-159 (3)). */
  saveDraftNickname(nickname: string): Promise<void>;
  /** Holds the old name for `holdDays` and stores the new one, no longer the default. */
  changeNickname(nickname: string, holdDays: number): Promise<void>;
  cityById(id: number): Promise<City | null>;
  /** GAP-MOD03-56: the nearest city within 50 km of the point, or null. */
  nearestCity(latitude: number, longitude: number): Promise<City | null>;
  /** Snaps the point to the grid (GAP-MOD03-55) and stores it with its city. */
  saveLocation(input: {
    source: 'gps' | 'city';
    point: { latitude: number; longitude: number } | null;
    preciseOk: boolean;
    city: City | null;
  }): Promise<void>;
  /** `redeem_beta_invite()`: false for an unknown, used, revoked or expired code. */
  redeemInvite(codeHash: string): Promise<boolean>;
  insertConsent(record: ConsentRecord): Promise<string>;
  signupConsentsGranted(): Promise<boolean>;
  setStep(step: number): Promise<void>;
}

export interface SetupStore {
  inTransaction<T>(memberId: string, run: (tx: SetupTx) => Promise<T>): Promise<T>;
}

export interface LegalDocument {
  id: string;
  kind: string;
  locale: string;
  version: string;
  title: string;
  shortVersionMd: string;
  bodyMd: string;
  status: 'published' | 'draft';
  publishedAt: Date | null;
  effectiveAt: Date | null;
  /** MOD-16-API-01 (plan §4.1): what the re-accept sheet and W35 show. */
  isMaterialChange: boolean;
  reacceptFrom: Date | null;
  changeSummary: string | null;
}

export interface LegalDocuments {
  /**
   * The version served for a kind and locale: the latest published one in effect; outside
   * production, the latest draft when none is published (TRX-140 (6)). No language fallback here.
   */
  current(kind: string, locale: string): Promise<LegalDocument | null>;
  byId(id: string): Promise<LegalDocument | null>;
  /** One named published version, in effect or not (GAP-MOD16-03); no drafts, no fallback. */
  version(kind: string, locale: string, version: string): Promise<LegalDocument | null>;
  /** Every published version, newest publication first (GAP-MOD16-03); no fallback here. */
  published(kind: string, locale: string): Promise<LegalDocument[]>;
}

export interface SetupConfig {
  nicknameCooldownDays(): Promise<number>;
  nicknameHoldDays(): Promise<number>;
  betaRequiresInvite(): Promise<boolean>;
}

export interface MemberSetupDeps {
  store: SetupStore;
  legal: LegalDocuments;
  config: SetupConfig;
  abuse: AbuseRuleEvaluator;
  inviteCodeHash: (code: string) => string;
  now?: () => Date;
}

export interface Caller {
  memberId: string;
}

export interface LocationResult {
  city: City | null;
}

const fieldProblem = (path: string, code: FieldCode, message: string) =>
  new ProblemError('validation', { errors: [{ path, code, message }] });

const notInOnboardingOrActive = () =>
  new ProblemError('illegal_state', { detail: 'The account cannot do this now.' });

const DAY_MS = 86_400_000;

export const createMemberSetup = (deps: MemberSetupDeps) => {
  const now = deps.now ?? (() => new Date());

  /** GAP-MOD03-60: the member's language, else English. */
  const servedDocument = async (kind: string, locale: string) =>
    (await deps.legal.current(kind, locale)) ??
    (locale === LEGAL_FALLBACK_LOCALE ? null : deps.legal.current(kind, LEGAL_FALLBACK_LOCALE));

  /** GAP-MOD16-03 (TRX-021): a named published version, with the same fallback. */
  const servedVersion = async (kind: string, locale: string, version: string) =>
    (await deps.legal.version(kind, locale, version)) ??
    (locale === LEGAL_FALLBACK_LOCALE
      ? null
      : deps.legal.version(kind, LEGAL_FALLBACK_LOCALE, version));

  const readLegal = async (
    kind: string,
    locale: string,
    version?: string,
  ): Promise<LegalDocument> => {
    const document =
      version === undefined
        ? await servedDocument(kind, locale)
        : await servedVersion(kind, locale, version);
    if (!document) throw new ProblemError('not_found');
    return document;
  };

  /**
   * GAP-MOD16-03 (TRX-021; MOD-16-API-01): the published versions in the member's language, else
   * in English when that language has none; 404 when neither has one.
   */
  const listLegalVersions = async (
    kind: string,
    locale: string,
  ): Promise<{ locale: string; versions: LegalDocument[] }> => {
    const own = await deps.legal.published(kind, locale);
    if (own.length > 0) return { locale, versions: own };
    if (locale !== LEGAL_FALLBACK_LOCALE) {
      const english = await deps.legal.published(kind, LEGAL_FALLBACK_LOCALE);
      if (english.length > 0) return { locale: LEGAL_FALLBACK_LOCALE, versions: english };
    }
    throw new ProblemError('not_found');
  };

  const usable = (account: SetupAccount | null): SetupAccount => {
    if (!account || (account.status !== 'onboarding' && account.status !== 'active')) {
      throw notInOnboardingOrActive();
    }
    return account;
  };

  /** Rule 24 and TRX-160: E4, G2 and AP2. */
  const setNickname = async (caller: Caller, raw: string): Promise<void> => {
    const nickname = normaliseName(raw);
    const length = Array.from(nickname).length;
    if (length < NICKNAME_MIN) throw fieldProblem('nickname', 'too_short', 'Too short');
    if (length > NICKNAME_MAX) throw fieldProblem('nickname', 'too_long', 'Too long');
    if (nicknameHasContactDetails(nickname)) {
      throw fieldProblem('nickname', 'contact_details', 'No contact details in a nickname');
    }
    const locale = await deps.store.inTransaction(
      caller.memberId,
      async (tx) => usable(await tx.account()).locale,
    );
    const verdict = await deps.abuse.evaluate({
      surface: 'nickname',
      text: nickname,
      locale,
      userId: caller.memberId,
    });
    if (verdict.blocked) {
      throw fieldProblem(
        'nickname',
        blockedNameCode(verdict.matches),
        'This nickname is not allowed',
      );
    }
    const [cooldownDays, holdDays] = await Promise.all([
      deps.config.nicknameCooldownDays(),
      deps.config.nicknameHoldDays(),
    ]);

    await deps.store.inTransaction(caller.memberId, async (tx) => {
      const account = usable(await tx.account());
      if (account.hasProfile && account.nickname === nickname) return;
      if (await tx.heldByOther(nickname)) throw new ProblemError('nickname_unavailable');
      if (!account.hasProfile) {
        if (account.status !== 'onboarding') throw notInOnboardingOrActive();
        await tx.saveDraftNickname(nickname);
        return;
      }
      // Free while signing up; afterwards one change per cooldown.
      if (account.status !== 'onboarding' && account.nicknameChangedAt) {
        const until = new Date(account.nicknameChangedAt.getTime() + cooldownDays * DAY_MS);
        if (until > now()) throw new ProblemError('cooldown', { until: until.toISOString() });
      }
      await tx.changeNickname(nickname, holdDays);
    });
  };

  /** Rules 22–23: C6 and OB3. */
  const setLocation = async (caller: Caller, input: LocationInput): Promise<LocationResult> => {
    const requiresInvite = await deps.config.betaRequiresInvite();
    return deps.store.inTransaction(caller.memberId, async (tx) => {
      const account = usable(await tx.account());
      if (!account.hasProfile) throw notInOnboardingOrActive();
      const signingUp = account.status === 'onboarding';
      if (signingUp && account.step < 10) {
        throw new ProblemError('illegal_state', { detail: 'Finish the earlier steps first.' });
      }
      let city: City | null;
      if (input.source === 'city') {
        city = await tx.cityById(input.cityId);
        if (!city) throw fieldProblem('city_id', 'not_allowed', 'Unknown city');
      } else {
        city = await tx.nearestCity(input.latitude, input.longitude);
      }
      if (signingUp) {
        const verdict = marketVerdict(
          city?.marketStatus ?? null,
          requiresInvite,
          Boolean(input.inviteCode),
        );
        if (verdict === 'waitlist') throw new ProblemError('market_waitlist');
        if (verdict === 'invite_required') throw new ProblemError('invite_required');
        if (
          verdict === 'redeem' &&
          !(await tx.redeemInvite(deps.inviteCodeHash(input.inviteCode!)))
        ) {
          throw fieldProblem('invite_code', 'not_allowed', 'This invite code cannot be used');
        }
      }
      await tx.saveLocation(
        input.source === 'gps'
          ? {
              source: 'gps',
              point: { latitude: input.latitude, longitude: input.longitude },
              preciseOk: input.preciseOk,
              city,
            }
          : { source: 'city', point: null, preciseOk: false, city },
      );
      return { city };
    });
  };

  /** Rule 21 and C6: append-only consent records. */
  const recordConsent = async (
    caller: Caller,
    input: Omit<ConsentRecord, 'version' | 'kind'> & { kind: string; version?: string | null },
  ): Promise<{ id: string; kind: MemberSetupConsentKind; version: string }> => {
    if (!(MEMBER_SETUP_CONSENT_KINDS as readonly string[]).includes(input.kind)) {
      throw fieldProblem('kind', 'not_allowed', 'Recorded by another part of the app');
    }
    const kind = input.kind as MemberSetupConsentKind;
    if (!actionAllowed(kind, input.action)) {
      throw fieldProblem('action', 'not_allowed', 'This consent cannot be withdrawn here');
    }

    const locale = await deps.store.inTransaction(
      caller.memberId,
      async (tx) => usable(await tx.account()).locale,
    );
    let version: string;
    if (kind in DOCUMENT_CONSENTS) {
      if (!input.documentId) throw fieldProblem('document_id', 'required', 'Name the document');
      const document = await deps.legal.byId(input.documentId);
      if (!document || document.kind !== kind) {
        throw fieldProblem('document_id', 'not_allowed', 'Not a document of this kind');
      }
      const current = await deps.legal.current(kind, document.locale);
      if (current?.id !== document.id) throw new ProblemError('version_not_current');
      version = document.version;
    } else {
      if (input.documentId) {
        throw fieldProblem('document_id', 'not_allowed', 'This consent names no document');
      }
      const source = await servedDocument(VERSION_FROM[kind as keyof typeof VERSION_FROM], locale);
      if (!source) throw new ProblemError('dependency_unavailable');
      version = source.version;
    }
    if (input.version && input.version !== version) throw new ProblemError('version_not_current');

    return deps.store.inTransaction(caller.memberId, async (tx) => {
      const account = usable(await tx.account());
      if (account.status === 'onboarding' && account.step < consentStep(kind)) {
        throw new ProblemError('illegal_state', { detail: 'Finish the earlier steps first.' });
      }
      const { version: _shown, ...record } = input;
      const id = await tx.insertConsent({ ...record, kind, version });
      if (
        account.status === 'onboarding' &&
        account.step === 9 &&
        (SIGNUP_CONSENT_KINDS as readonly string[]).includes(kind) &&
        (await tx.signupConsentsGranted())
      ) {
        await tx.setStep(10);
      }
      return { id, kind, version };
    });
  };

  return { setNickname, setLocation, recordConsent, readLegal, listLegalVersions };
};

export type MemberSetup = ReturnType<typeof createMemberSetup>;
