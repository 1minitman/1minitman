import {
  ConsentResponseSchema,
  LegalDocumentSchema,
  LocationResponseSchema,
  MemberCityOptionSchema,
  MemberOptionsPageSchema,
  PushTokenSchema,
  OnboardingCompleteResponseSchema,
  OnboardingStepResponseSchema,
} from '@1minitman/contracts';
import { useSessionStore } from '@/stores/session';
import { api, parseResponse } from '../api';
import type { AppError } from '../errors';

/**
 * The calls of the set-up screens (MOD-03-MOB-05), each a merged route of MOD-03's API:
 * `PATCH /v1/me/onboarding` for C1–C4 (MOD-03-API-03b), the C5 consents and the legal read
 * (`POST /v1/consents`, `GET /v1/legal/{kind}`, MOD-03-API-03c) and `POST /v1/me/onboarding/complete`
 * (C8). Every failure arrives as an `AppError` from the API client.
 */

export type Gender = 'man' | 'woman';
export type Interest = 'men' | 'women' | 'both';
export type Intention = 'long_term' | 'long_open_short' | 'short_term' | 'friends' | 'figuring_out';

export type SetUpStep =
  | { step: 'birth_date'; birth_date: string }
  | { step: 'gender'; gender: Gender }
  | { step: 'interested_in'; interested_in: Interest }
  | { step: 'intention'; intention: Intention };

/** The member's `onboarding_step` after a save: the screen the app shows next. */
const setStep = (step: number) => {
  const { member, setMember } = useSessionStore.getState();
  if (member) setMember({ ...member, onboarding_step: step });
};

/** C1–C4: saves one step and answers the step to show next. */
export const saveSetUpStep = async (body: SetUpStep): Promise<number> => {
  const { data } = await api.PATCH('/v1/me/onboarding', { body });
  const next = parseResponse(OnboardingStepResponseSchema, data).onboarding_step;
  setStep(next);
  return next;
};

/**
 * C1's under-18 answer: the API has deleted the account and paused sign-up on the device for 30
 * days (403 `age_gate_blocked`), so the session is gone too.
 */
export const isAgeGateBlocked = (error: AppError): boolean => error.reason === 'age_gate_blocked';

/** The three documents C5 links and records consent to, by the kind each is. */
export const RULE_DOCUMENTS = ['terms', 'privacy', 'guidelines'] as const;
export type RuleDocument = (typeof RULE_DOCUMENTS)[number];
export type RuleDocuments = Record<RuleDocument, { id: string; version: string }>;

/** C5: the current Terms, Privacy and Guidelines in the member's locale (else English). */
export const loadRuleDocuments = async (locale: string): Promise<RuleDocuments> => {
  const read = async (kind: RuleDocument) => {
    const { data } = await api.GET('/v1/legal/{kind}', {
      params: { path: { kind }, query: { locale: locale as 'en' } },
    });
    const document = parseResponse(LegalDocumentSchema, data);
    return { id: document.id, version: document.version };
  };
  const [terms, privacy, guidelines] = await Promise.all(RULE_DOCUMENTS.map(read));
  return { terms: terms!, privacy: privacy!, guidelines: guidelines! };
};

/** The step the account is at once all four C5 consents are recorded: C6. */
export const AFTER_RULES_STEP = 10;

/**
 * C5's "I agree, continue": the four consents, one request each, in the board's order: 18 or
 * older (it names no document), then Terms, Privacy and Guidelines with the version shown. The
 * fourth moves the account to step 10. Consents are append-only, so sending them again after a
 * failure records them again; it does no harm.
 */
export const recordRuleConsents = async (documents: RuleDocuments): Promise<number> => {
  const record = async (body: {
    kind: 'age_18' | RuleDocument;
    document_id?: string;
    version?: string;
  }) => {
    const { data } = await api.POST('/v1/consents', {
      body: { ...body, action: 'granted', screen_code: 'C5' },
    });
    parseResponse(ConsentResponseSchema, data);
  };
  await record({ kind: 'age_18' });
  for (const kind of RULE_DOCUMENTS) {
    await record({ kind, document_id: documents[kind].id, version: documents[kind].version });
  }
  setStep(AFTER_RULES_STEP);
  return AFTER_RULES_STEP;
};

/** C8: all ten steps done; the account becomes active (BASIC) and N11 is sent by the API. */
export const completeOnboarding = async (): Promise<void> => {
  const { data } = await api.POST('/v1/me/onboarding/complete', {});
  const { status } = parseResponse(OnboardingCompleteResponseSchema, data);
  const { member, setMember } = useSessionStore.getState();
  if (member) setMember({ ...member, status });
};

/** A city C6 can show and send (`GET /v1/options/cities`, MOD-02). */
export interface CityOption {
  id: number;
  name: string;
  country: string;
  admin_area: string | null;
}

/** The most cities C6's list shows at once (the board draws four). */
export const CITY_RESULTS = 4;

/** C6's city search: names that match what the member typed, in the catalogue's order. */
export const searchCities = async (query: string): Promise<CityOption[]> => {
  const q = query.trim();
  if (!q) return [];
  const { data } = await api.GET('/v1/options/{type}', {
    params: { path: { type: 'cities' }, query: { q: q.slice(0, 60) } },
  });
  const page = parseResponse(MemberOptionsPageSchema, data);
  return page.items
    .flatMap((item) => {
      const city = MemberCityOptionSchema.safeParse(item);
      return city.success ? [city.data] : [];
    })
    .slice(0, CITY_RESULTS)
    .map(({ id, name, country, admin_area }) => ({ id, name, country, admin_area }));
};

export type LocationChoice = (
  | { source: 'gps'; latitude: number; longitude: number; precise_ok: boolean }
  | { source: 'city'; city_id: number }
) & {
  /** A beta city's invite code, sent again with the same choice once asked for (P-0946). */
  invite_code?: string;
};

/**
 * C6: the member's location. A GPS point first records the `location` consent (C6), since a
 * picked city is not the device's location (coordinator, 12 Dec 2026); the API snaps the point to
 * about 1 km and takes the nearest city. A beta city that needs an invite (`invite_required`) or a
 * waitlist city (`market_waitlist`) is refused with nothing saved (GAP-MOD03-09).
 */
export const saveLocation = async (choice: LocationChoice): Promise<{ city: string | null }> => {
  if (choice.source === 'gps') {
    const { data } = await api.POST('/v1/consents', {
      body: { kind: 'location', action: 'granted', screen_code: 'C6' },
    });
    parseResponse(ConsentResponseSchema, data);
  }
  const { data } = await api.PUT('/v1/me/location', { body: choice });
  const saved = parseResponse(LocationResponseSchema, data);
  return { city: saved.city?.name ?? null };
};

/**
 * C7: this device's push token with what the system allowed (MOD-11-API-02). A `denied` token is
 * kept too, so NT1 can say "Off in phone settings" (GAP-MOD11-59).
 */
export const registerPushToken = async (body: {
  token: string;
  platform: 'ios' | 'android';
  os_permission: 'granted' | 'denied' | 'provisional';
}): Promise<void> => {
  const { data } = await api.POST('/v1/me/push-tokens', { body });
  parseResponse(PushTokenSchema, data);
};
