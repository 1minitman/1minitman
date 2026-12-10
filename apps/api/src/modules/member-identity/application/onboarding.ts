import type { FieldCode } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import type { AbuseRuleEvaluator } from './abuse-rules';
import type { AbuseRuleMatch } from '../domain/abuse-rules';
import {
  defaultNickname,
  FINAL_ONBOARDING_STEP,
  judgeBirthDate,
  nicknameProblem,
  normaliseName,
  ONBOARDING_STEPS,
  stepAfter,
  stepApplies,
  type OnboardingStepName,
  type SignupPath,
} from '../domain/onboarding';

/**
 * Onboarding steps and completion (MOD-03-API-03b; TRX-067, TRX-060, TRX-159; rules 19–21, 24).
 * Each step saves at once and answers the next step; a step already done may be sent again. The
 * routes check `users.status` themselves (GAP-MOD03-49): the member guard does not (GAP-MOD03-54).
 */

export type Gender = 'man' | 'woman';
export type Interest = 'men' | 'women' | 'both';
export type Intention = 'long_term' | 'long_open_short' | 'short_term' | 'friends' | 'figuring_out';

export type OnboardingInput =
  | { step: 'name'; firstName: string; lastName: string | null }
  | { step: 'password'; password: string }
  | { step: 'birth_date'; birthDate: string }
  | { step: 'gender'; gender: Gender }
  | { step: 'interested_in'; interestedIn: Interest }
  | { step: 'intention'; intention: Intention };

/** Steps 5–7 (and a provider nickname) until C4 creates the profile (TRX-067). */
export interface OnboardingDraft {
  birth_date?: string;
  birth_date_locked_at?: string;
  gender?: Gender;
  interested_in?: Interest;
  nickname?: string;
  /**
   * Where `nickname` came from: `chosen` when the member typed it on E4 before C4, `provider`
   * for a Google or Apple nickname. Only a chosen one is stored as not the default (TRX-159 (3)).
   */
  nickname_source?: 'provider' | 'chosen';
}

export interface OnboardingState {
  status: string;
  step: number;
  path: SignupPath;
  locale: string;
  firstName: string | null;
  draft: OnboardingDraft;
  /** The profile's birth date once C4 created it, else null. */
  profileBirthDate: string | null;
  hasProfile: boolean;
}

export interface NewProfile {
  nickname: string;
  /** False only when the member chose the nickname on E4 (TRX-159 (3)). */
  nicknameIsDefault: boolean;
  birthDate: string;
  birthDateLockedAt: string;
  gender: Gender;
  interestedIn: Interest;
  intention: Intention;
}

/** One member transaction with the `users` row locked. */
export interface OnboardingTx {
  state(): Promise<OnboardingState | null>;
  saveName(firstName: string, lastName: string | null): Promise<void>;
  savePassword(hash: string): Promise<void>;
  saveDraft(draft: OnboardingDraft): Promise<void>;
  /** C2–C4 answers sent again after the profile exists. */
  saveProfileAnswer(field: 'gender' | 'interested_in' | 'intention', value: string): Promise<void>;
  /** Creates the profile and clears the draft. */
  createProfile(profile: NewProfile): Promise<void>;
  setStep(step: number): Promise<void>;
  /** C5's four consents and C6's location are present (written by task 4c). */
  setupDone(): Promise<boolean>;
  /** Status active, `onboarding_completed_at`, `role_history`, N11 queued. */
  complete(): Promise<void>;
  /**
   * Rule 20, TRX-060: deletes the account (its sessions go with it) and blocks the device of
   * `sessionId` for 30 days. Answers whether a device was blocked.
   */
  removeUnderAge(sessionId: string): Promise<boolean>;
}

export interface OnboardingStore {
  inTransaction<T>(memberId: string, run: (tx: OnboardingTx) => Promise<T>): Promise<T>;
}

/** Revokes a session at once (`sess:deny:{session}`) and drops cached entitlements. */
export interface SessionCleanup {
  denySession(sessionId: string): Promise<void>;
  clearEntitlements(memberId: string): Promise<void>;
}

export interface OnboardingDeps {
  store: OnboardingStore;
  abuse: AbuseRuleEvaluator;
  /** Checks a new password and answers its hash (the credential core). */
  newPassword: (raw: string) => Promise<string>;
  cleanup: SessionCleanup;
  logger: Logger;
  now?: () => Date;
}

export interface Caller {
  memberId: string;
  sessionId: string;
}

const fieldProblem = (path: string, code: FieldCode, message: string) =>
  new ProblemError('validation', { errors: [{ path, code, message }] });

const notInOnboarding = () =>
  new ProblemError('illegal_state', { detail: 'The account is not in onboarding.' });

const blockedCode = (matches: AbuseRuleMatch[]) =>
  matches.some((m) => m.action === 'block_inline' && m.key === 'reserved_names')
    ? 'reserved'
    : 'not_allowed';

/** C1–C3's answers from the draft, which C4 needs all of. */
const draftAnswers = (draft: OnboardingDraft) => {
  const { birth_date, birth_date_locked_at, gender, interested_in } = draft;
  if (!birth_date || !birth_date_locked_at || !gender || !interested_in) {
    throw new ProblemError('illegal_state', { detail: 'Finish the earlier steps first.' });
  }
  return {
    birthDate: birth_date,
    birthDateLockedAt: birth_date_locked_at,
    gender,
    interestedIn: interested_in,
  };
};

export const createOnboarding = (deps: OnboardingDeps) => {
  const now = deps.now ?? (() => new Date());

  /** Rule 24: the reserved-name and other inline rules on the first name. */
  const checkFirstName = async (caller: Caller, firstName: string, locale: string) => {
    const verdict = await deps.abuse.evaluate({
      surface: 'first_name',
      text: firstName,
      locale,
      userId: caller.memberId,
    });
    if (verdict.blocked) {
      throw fieldProblem('first_name', blockedCode(verdict.matches), 'This name is not allowed');
    }
  };

  /** GAP-MOD03-53 (a): the nickname C4 stores, or a 422 that sends the app to E4. */
  const nicknameFor = async (caller: Caller, state: OnboardingState): Promise<string> => {
    const nickname = state.draft.nickname ?? defaultNickname(state.firstName ?? '');
    const problem = nicknameProblem(nickname);
    if (problem) throw fieldProblem('nickname', problem, 'Choose a nickname first');
    const verdict = await deps.abuse.evaluate({
      surface: 'nickname',
      text: nickname,
      locale: state.locale,
      userId: caller.memberId,
    });
    if (verdict.blocked) {
      throw fieldProblem('nickname', blockedCode(verdict.matches), 'Choose a nickname first');
    }
    return nickname;
  };

  const legal = (state: OnboardingState | null, step: OnboardingStepName): OnboardingState => {
    if (!state || state.status !== 'onboarding') throw notInOnboarding();
    if (!stepApplies(step, state.path)) {
      throw new ProblemError('illegal_state', { detail: 'This step is not on your sign-up path.' });
    }
    if (ONBOARDING_STEPS[step] > state.step) {
      throw new ProblemError('illegal_state', { detail: 'Finish the earlier steps first.' });
    }
    return state;
  };

  /** Saves one step and answers the next step to show. */
  const save = async (caller: Caller, input: OnboardingInput): Promise<{ step: number }> => {
    // Slow or outside work first, never inside the transaction: the password hash and breach
    // check, and the name rules (which record their hits).
    let passwordHash: string | null = null;
    let firstName = '';
    let lastName: string | null = null;
    if (input.step === 'password') passwordHash = await deps.newPassword(input.password);
    if (input.step === 'name') {
      firstName = normaliseName(input.firstName);
      lastName = input.lastName === null ? null : normaliseName(input.lastName) || null;
      if (!firstName) throw fieldProblem('first_name', 'required', 'Enter a first name');
    }
    if (input.step === 'birth_date') {
      const verdict = judgeBirthDate(input.birthDate, now());
      if (verdict === 'out_of_range') {
        throw fieldProblem('birth_date', 'out_of_range', 'Not a possible birth date');
      }
      if (verdict === 'under_age') return removeUnderAge(caller);
    }

    if (input.step === 'name') {
      const locale = await deps.store.inTransaction(caller.memberId, async (tx) => {
        const state = legal(await tx.state(), 'name');
        return state.locale;
      });
      await checkFirstName(caller, firstName, locale);
    }

    const pending = await deps.store.inTransaction(caller.memberId, async (tx) => {
      const state = legal(await tx.state(), input.step);
      const next = Math.max(state.step, stepAfter(input.step, state.path));
      switch (input.step) {
        case 'name':
          await tx.saveName(firstName, lastName);
          break;
        case 'password':
          await tx.savePassword(passwordHash!);
          break;
        case 'birth_date': {
          const locked = state.profileBirthDate ?? state.draft.birth_date;
          if (locked !== undefined && locked !== null) {
            if (locked !== input.birthDate) {
              throw new ProblemError('illegal_state', {
                detail: 'The birth date is locked once confirmed.',
              });
            }
            break;
          }
          await tx.saveDraft({
            ...state.draft,
            birth_date: input.birthDate,
            birth_date_locked_at: now().toISOString(),
          });
          break;
        }
        case 'gender':
          if (state.hasProfile) await tx.saveProfileAnswer('gender', input.gender);
          else await tx.saveDraft({ ...state.draft, gender: input.gender });
          break;
        case 'interested_in':
          if (state.hasProfile) await tx.saveProfileAnswer('interested_in', input.interestedIn);
          else await tx.saveDraft({ ...state.draft, interested_in: input.interestedIn });
          break;
        case 'intention': {
          if (state.hasProfile) {
            await tx.saveProfileAnswer('intention', input.intention);
            break;
          }
          draftAnswers(state.draft);
          // The nickname check reads abuse rules and records hits: done outside, then retried.
          return { needsNickname: state };
        }
      }
      await tx.setStep(next);
      return { step: next };
    });
    if (pending.step !== undefined) return { step: pending.step };

    const nickname = await nicknameFor(caller, pending.needsNickname!);
    return deps.store.inTransaction(caller.memberId, async (tx) => {
      const state = legal(await tx.state(), 'intention');
      const next = Math.max(state.step, stepAfter('intention', state.path));
      if (state.hasProfile) {
        await tx.saveProfileAnswer('intention', (input as { intention: Intention }).intention);
      } else {
        await tx.createProfile({
          ...draftAnswers(state.draft),
          nickname,
          nicknameIsDefault: state.draft.nickname_source !== 'chosen',
          intention: (input as { intention: Intention }).intention,
        });
      }
      await tx.setStep(next);
      return { step: next };
    });
  };

  /** Rule 20: no account is kept, the device is blocked, the session ends now. */
  const removeUnderAge = async (caller: Caller): Promise<never> => {
    const blocked = await deps.store.inTransaction(caller.memberId, async (tx) => {
      const state = legal(await tx.state(), 'birth_date');
      // A confirmed date cannot be replaced, so it cannot be replaced by an under-18 one either.
      if (state.profileBirthDate ?? state.draft.birth_date) {
        throw new ProblemError('illegal_state', {
          detail: 'The birth date is locked once confirmed.',
        });
      }
      return tx.removeUnderAge(caller.sessionId);
    });
    if (!blocked) deps.logger.warn('under-18 sign-up had no device to block');
    await deps.cleanup.denySession(caller.sessionId);
    throw new ProblemError('age_gate_blocked');
  };

  /** C8: all ten steps done; the account becomes active with role BASIC and N11 is queued. */
  const complete = async (caller: Caller): Promise<{ status: 'active' }> => {
    const changed = await deps.store.inTransaction(caller.memberId, async (tx) => {
      const state = await tx.state();
      if (!state) throw notInOnboarding();
      if (state.status === 'active') return false;
      if (state.status !== 'onboarding') throw notInOnboarding();
      if (state.step < FINAL_ONBOARDING_STEP || !state.hasProfile || !(await tx.setupDone())) {
        throw new ProblemError('onboarding_incomplete');
      }
      await tx.complete();
      return true;
    });
    if (changed) await deps.cleanup.clearEntitlements(caller.memberId);
    return { status: 'active' };
  };

  return { save, complete };
};

export type Onboarding = ReturnType<typeof createOnboarding>;
