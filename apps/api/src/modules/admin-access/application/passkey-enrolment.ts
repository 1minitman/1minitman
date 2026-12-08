import type { ProblemCode } from '@1minitman/contracts';
import type {
  Caller,
  PasskeyCredential,
  PasskeyVerifier,
  SignInRepository,
  SignInState,
} from './sign-in-ports';

/*
 * Adding a passkey to one's own account (MOD-01-API-04c, [ADM A02] passkey enrolment):
 * 1. a label → creation options, the challenge kept for this session (5 minutes, used once);
 * 2. the attestation, with user verification → a confirmed `webauthn` factor, audited
 *    `admin.mfa.enrol`. Reachable from a recovery-code session (rule 15).
 * Both steps need a factor verified on this session within the step-up window, so a taken-over
 * session cannot add a lasting factor of its own; a fresh sign-in counts (GAP-MOD01-16 (g)). An
 * invited admin's enrolment session needs none: it reaches only enrolment (GAP-MOD01-17 (c)).
 */

export interface PasskeyEnrolmentRepository {
  /**
   * True when this session verified a factor within `admin.reauth_window_minutes`; false when
   * not, or when the window is missing (step-up is never skipped for want of a setting).
   */
  recentlyVerified(sessionId: string, at: Date): Promise<boolean>;
  /**
   * Inserts the confirmed factor with its audit row; `duplicate` if the credential exists. A
   * session made with a recovery code takes the new factor, so it is no longer narrowed.
   */
  enrolPasskey(input: {
    caller: Caller;
    adminId: string;
    sessionId: string;
    label: string;
    credential: PasskeyCredential & { aaguid: string | null };
    at: Date;
  }): Promise<{ id: string } | 'duplicate'>;
}

export interface PasskeyEnrolmentDeps {
  repository: Pick<SignInRepository, 'findById' | 'confirmedFactors'> & PasskeyEnrolmentRepository;
  state: Pick<SignInState, 'putChallenge' | 'takeChallenge'>;
  passkeys: PasskeyVerifier | null;
  now?: () => Date;
}

type Refusal = { ok: false; code: ProblemCode };

const challengeKey = (sessionId: string) => `register:${sessionId}`;

export const createPasskeyEnrolment = (deps: PasskeyEnrolmentDeps) => {
  const now = deps.now ?? (() => new Date());
  const { repository: repo } = deps;

  /** The admin after step-up; an invited admin's enrolment session needs none (GAP-MOD01-17 (c)). */
  const signedIn = async (adminId: string, sessionId: string) => {
    const admin = await repo.findById(adminId);
    if (!admin) return { ok: false, code: 'unauthenticated' } as Refusal;
    if (admin.status !== 'invited' && !(await repo.recentlyVerified(sessionId, now()))) {
      return { ok: false, code: 'reauth_required' } as Refusal;
    }
    return admin;
  };

  const options = async (
    adminId: string,
    sessionId: string,
    label: string,
  ): Promise<{ ok: true; options: object } | Refusal> => {
    if (!deps.passkeys) return { ok: false, code: 'dependency_unavailable' };
    const admin = await signedIn(adminId, sessionId);
    if ('ok' in admin) return admin;
    // Every factor of the account, so the same authenticator is not added twice.
    const exclude = (await repo.confirmedFactors(adminId)).flatMap((f) =>
      f.passkey ? [f.passkey] : [],
    );
    const created = await deps.passkeys.registrationOptions({
      adminId,
      email: admin.email,
      exclude,
    });
    await deps.state.putChallenge(
      challengeKey(sessionId),
      JSON.stringify({ challenge: created.challenge, label }),
    );
    return { ok: true, options: created.options };
  };

  const verify = async (
    adminId: string,
    sessionId: string,
    response: unknown,
    caller: Caller,
  ): Promise<{ ok: true; factor: { id: string; kind: 'webauthn'; label: string } } | Refusal> => {
    if (!deps.passkeys) return { ok: false, code: 'dependency_unavailable' };
    const admin = await signedIn(adminId, sessionId);
    if ('ok' in admin) return admin;
    const kept = await deps.state.takeChallenge(challengeKey(sessionId));
    if (!kept) return { ok: false, code: 'code_wrong' };
    const { challenge, label } = JSON.parse(kept) as { challenge: string; label: string };
    const credential = await deps.passkeys.verifyRegistration({ response, challenge });
    if (!credential) return { ok: false, code: 'code_wrong' };
    const enrolled = await repo.enrolPasskey({
      caller,
      adminId,
      sessionId,
      label,
      credential,
      at: now(),
    });
    if (enrolled === 'duplicate') return { ok: false, code: 'duplicate' };
    return { ok: true, factor: { id: enrolled.id, kind: 'webauthn', label } };
  };

  return { options, verify };
};

export type PasskeyEnrolment = ReturnType<typeof createPasskeyEnrolment>;
