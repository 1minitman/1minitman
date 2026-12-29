import type { FieldCode, ProblemCode } from '@1minitman/contracts';
import { translate, type MessageKey } from '@1minitman/i18n';
import { FieldEncryptionError, type FieldCipher } from '../../../platform/crypto';
import type { BreachCheck } from '../../../platform/passwords';
import { hashPassword, normalisePassword, verifyPassword } from '../../../platform/passwords';
import { ADMIN_PASSWORD_MAX_LENGTH, passwordProblem } from '../domain/password-policy';
import { newRecoveryCodes } from '../domain/recovery-codes';
import { base32Encode, generateTotpSecret, matchTotp, totpUri } from '../domain/totp';
import type { PasskeyEnrolmentRepository } from './passkey-enrolment';
import { TOTP_SECRET_COLUMN } from './sign-in';
import type { Caller, SignInRepository, SignInState } from './sign-in-ports';
import { announcer, type SessionsEnded } from './sessions';

/*
 * The signed-in admin's own account (MOD-01-API-04d, rules 14–17, [ADM A02]):
 * password, authenticator-app enrolment, factor removal and a new batch of recovery codes.
 * Every write needs a factor verified on this session within the step-up window, except for an
 * invited admin's enrolment session, which reaches only these routes (GAP-MOD01-16 (g), 17 (c)).
 */

/** **Recommendation** (GAP-MOD01-17 (b)): the issuer an authenticator app shows. */
export const TOTP_ISSUER = '1minitman admin';

export interface OwnAccountRepository
  extends
    Pick<SignInRepository, 'findById' | 'confirmedFactors'>,
    Pick<PasskeyEnrolmentRepository, 'recentlyVerified'> {
  /** `admin.password_min_length`, or null when missing or not a whole number in 12–128. */
  passwordMinLength(): Promise<number | null>;
  /** Sets the hash, clears `password_change_required`, activates an invited admin when ready. */
  setPassword(input: Session & { hash: string; at: Date }): Promise<void>;
  /** Replaces any unconfirmed TOTP factor of the admin with this one. */
  startTotp(input: {
    adminId: string;
    factorId: string;
    label: string;
    secretEnc: Uint8Array;
  }): Promise<void>;
  /** The secret of an unconfirmed, unrevoked TOTP factor of this admin, or null. */
  pendingTotp(
    adminId: string,
    factorId: string,
  ): Promise<{ label: string; secretEnc: Uint8Array } | null>;
  /** Confirms it (`admin.mfa.enrol`); the session takes it if it had none; may activate. */
  confirmTotp(input: Session & { factorId: string; at: Date }): Promise<'confirmed' | 'not_found'>;
  /** Revokes a confirmed factor (`admin.mfa.remove`) unless it is the last one (rule 14). */
  removeFactor(
    input: Session & { factorId: string; at: Date },
  ): Promise<'removed' | 'not_found' | 'last'>;
  /** `admin_issue_recovery_codes()`: a new batch of 10, the old one revoked (rule 15). */
  issueRecoveryCodes(input: Session & { digests: Uint8Array[] }): Promise<void>;
}

interface Session {
  caller: Caller;
  adminId: string;
  sessionId: string;
}

export interface OwnAccountDeps {
  repository: OwnAccountRepository;
  breach: BreachCheck;
  cipher: FieldCipher;
  state: Pick<SignInState, 'claimTotpStep'>;
  /** A password change or a factor removal ends the other sessions (`session.revoked`). */
  sessionsEnded?: SessionsEnded;
  now?: () => Date;
}

type Refusal = { ok: false; code: ProblemCode; details?: Record<string, unknown> };
type Done<T = object> = ({ ok: true } & T) | Refusal;

/**
 * The en catalogue's `error.field.<code>` with its placeholders filled (P-0631): `FieldErrorSchema`
 * needs a message, and clients show their own catalogue text for the code.
 */
const fieldMessage = (code: FieldCode, values: Readonly<Record<string, string | number>>) =>
  translate('en', `error.field.${code}` as MessageKey).replace(/\{(\w+)\}/g, (all, name: string) =>
    values[name] === undefined ? all : String(values[name]),
  );

const fieldRefusal = (
  path: string,
  code: FieldCode,
  values: Readonly<Record<string, string | number>> = {},
): Refusal => ({
  ok: false,
  code: 'validation',
  details: {
    errors: [{ path, code, message: fieldMessage(code, { label: 'Password', ...values }) }],
  },
});

export const createOwnAccount = (deps: OwnAccountDeps) => {
  const now = deps.now ?? (() => new Date());
  const { repository: repo } = deps;
  const announce = announcer(deps.sessionsEnded);

  /** The admin, after the step-up check; an invited admin's enrolment session needs none. */
  const signedIn = async (adminId: string, sessionId: string) => {
    const admin = await repo.findById(adminId);
    if (!admin) return { ok: false, code: 'unauthenticated' } as Refusal;
    if (admin.status !== 'invited' && !(await repo.recentlyVerified(sessionId, now()))) {
      return { ok: false, code: 'reauth_required' } as Refusal;
    }
    return { ok: true as const, admin };
  };

  /** Rule 17: length, the e-mail local part and "1minit", the breached list, not the current. */
  const setPassword = async (
    adminId: string,
    sessionId: string,
    raw: string,
    caller: Caller,
  ): Promise<Done> => {
    const found = await signedIn(adminId, sessionId);
    if (!found.ok) return found;
    const minLength = await repo.passwordMinLength();
    if (minLength === null) return { ok: false, code: 'dependency_unavailable' };
    const password = normalisePassword(raw);
    const problem = passwordProblem(password, { minLength, email: found.admin.email });
    if (problem) {
      return fieldRefusal('password', problem, {
        min: minLength,
        max: ADMIN_PASSWORD_MAX_LENGTH,
      });
    }
    const current = found.admin.passwordHash;
    if (current && (await verifyPassword(password, current, 'admin'))) {
      return fieldRefusal('password', 'not_allowed');
    }
    // A list that cannot be read throws 503: a password is never accepted unchecked.
    if (await deps.breach.isBreached(password)) return fieldRefusal('password', 'breached');
    // The write moves `password_set_at`, which ends every sign-in that proved the old password
    // and has not finished: the factor step compares it (GAP-MOD01-24, review of #123).
    await repo.setPassword({
      caller,
      adminId,
      sessionId,
      hash: await hashPassword(password, 'admin'),
      at: now(),
    });
    await announce(adminId);
    return { ok: true };
  };

  /** The break-glass account enrols no TOTP: its hardware key only (point 14, TRX-123). */
  const noTotp: Refusal = {
    ok: false,
    code: 'illegal_state',
    details: { cause: 'break_glass', detail: 'the break-glass account uses its hardware key' },
  };

  /** Step 1: a new secret, encrypted to its own row before the insert, shown once. */
  const startTotp = async (
    adminId: string,
    sessionId: string,
    label: string,
  ): Promise<Done<{ factorId: string; secret: string; uri: string }>> => {
    const found = await signedIn(adminId, sessionId);
    if (!found.ok) return found;
    if (found.admin.isBreakGlass) return noTotp;
    const secret = generateTotpSecret();
    try {
      const factorId = crypto.randomUUID();
      const secretEnc = await deps.cipher
        .encrypt(TOTP_SECRET_COLUMN, factorId, secret)
        .catch((error: unknown) => {
          if (error instanceof FieldEncryptionError) return null;
          throw error;
        });
      if (!secretEnc) return { ok: false, code: 'dependency_unavailable' };
      await repo.startTotp({ adminId, factorId, label, secretEnc });
      return {
        ok: true,
        factorId,
        secret: base32Encode(secret),
        uri: totpUri(secret, TOTP_ISSUER, found.admin.email),
      };
    } finally {
      secret.fill(0);
    }
  };

  /** Step 2: a code from the app confirms the factor; the code's step is spent (rule 12). */
  const confirmTotp = async (
    adminId: string,
    sessionId: string,
    factorId: string,
    code: string,
    caller: Caller,
  ): Promise<Done<{ factor: { id: string; kind: 'totp'; label: string } }>> => {
    const found = await signedIn(adminId, sessionId);
    if (!found.ok) return found;
    if (found.admin.isBreakGlass) return noTotp;
    const pending = await repo.pendingTotp(adminId, factorId);
    if (!pending) return { ok: false, code: 'not_found' };
    let secret: Uint8Array;
    try {
      secret = await deps.cipher.decrypt(TOTP_SECRET_COLUMN, factorId, pending.secretEnc);
    } catch (error) {
      if (error instanceof FieldEncryptionError)
        return { ok: false, code: 'dependency_unavailable' };
      throw error;
    }
    try {
      const step = matchTotp(secret, code, now());
      if (step === null || !(await deps.state.claimTotpStep(factorId, step))) {
        return { ok: false, code: 'code_wrong' };
      }
    } finally {
      secret.fill(0);
    }
    const confirmed = await repo.confirmTotp({ caller, adminId, sessionId, factorId, at: now() });
    if (confirmed === 'not_found') return { ok: false, code: 'not_found' };
    return { ok: true, factor: { id: factorId, kind: 'totp', label: pending.label } };
  };

  /** Rule 14: never the last confirmed factor. */
  const removeFactor = async (
    adminId: string,
    sessionId: string,
    factorId: string,
    caller: Caller,
  ): Promise<Done> => {
    const found = await signedIn(adminId, sessionId);
    if (!found.ok) return found;
    const removed = await repo.removeFactor({ caller, adminId, sessionId, factorId, at: now() });
    if (removed === 'not_found') return { ok: false, code: 'not_found' };
    if (removed === 'last') return { ok: false, code: 'last_method' };
    await announce(adminId);
    return { ok: true };
  };

  /** Rule 15: 10 new codes, shown once; the previous unused batch stops working. */
  const regenerateRecoveryCodes = async (
    adminId: string,
    sessionId: string,
    caller: Caller,
  ): Promise<Done<{ codes: string[] }>> => {
    const found = await signedIn(adminId, sessionId);
    if (!found.ok) return found;
    const { codes, digests } = newRecoveryCodes();
    await repo.issueRecoveryCodes({ caller, adminId, sessionId, digests });
    return { ok: true, codes };
  };

  return { setPassword, startTotp, confirmTotp, removeFactor, regenerateRecoveryCodes };
};

export type OwnAccount = ReturnType<typeof createOwnAccount>;
