import { describe, expect, it } from 'vitest';
import {
  FACTOR_ENROLMENT_PATH,
  PASSWORD_CHANGE_PATH,
  SIGNED_OUT_PATH,
  SIGN_IN_PATH,
  needsSession,
  safeReturnPath,
  sessionRedirect,
} from './session-redirect';

describe('sessionRedirect', () => {
  it('sends a missing or expired session to sign-in and keeps where the admin was', () => {
    expect(sessionRedirect(401, 'unauthenticated', '/members?status=active')).toEqual({
      to: SIGN_IN_PATH,
      next: '/members?status=active',
    });
    expect(sessionRedirect(401, 'session_expired', '/overview')).toEqual({
      to: SIGN_IN_PATH,
      next: '/overview',
    });
    expect(sessionRedirect(401, 'session_expired', '/')).toEqual({ to: SIGN_IN_PATH });
  });

  it('sends a required password change to the password screen', () => {
    expect(sessionRedirect(403, 'password_change_required', '/members')).toEqual({
      to: PASSWORD_CHANGE_PATH,
    });
  });

  it('sends a session that ended for good to the signed-out page, with why', () => {
    expect(sessionRedirect(401, 'session_expired', '/members', 'expired')).toEqual({
      to: SIGNED_OUT_PATH,
      reason: 'session-ended',
    });
    expect(sessionRedirect(401, 'session_expired', '/members', 'revoked')).toEqual({
      to: SIGNED_OUT_PATH,
      reason: 'signed-out-elsewhere',
    });
    // Idle time is a lock, not an ending: sign in and come back.
    expect(sessionRedirect(401, 'session_expired', '/members', 'idle')).toEqual({
      to: SIGN_IN_PATH,
      next: '/members',
    });
    expect(sessionRedirect(403, 'suspended', '/members')).toEqual({
      to: SIGNED_OUT_PATH,
      reason: 'access-changed',
    });
  });

  it('sends a session with a factor still to add to that step', () => {
    expect(sessionRedirect(403, 'mfa_enrolment_required', '/members')).toEqual({
      to: FACTOR_ENROLMENT_PATH,
    });
    expect(sessionRedirect(403, 'mfa_enrolment_required', '/enrol/mfa')).toBeUndefined();
  });

  it('leaves every other answer alone', () => {
    expect(sessionRedirect(403, 'reauth_required', '/account/security')).toBeUndefined();
    expect(sessionRedirect(403, 'forbidden', '/members')).toBeUndefined();
    expect(sessionRedirect(401, 'step_up_required', '/members')).toBeUndefined();
    expect(sessionRedirect(401, undefined, '/members')).toBeUndefined();
    expect(sessionRedirect(200, 'unauthenticated', '/members')).toBeUndefined();
    expect(sessionRedirect(403, 'unauthenticated', '/members')).toBeUndefined();
  });

  it('never redirects from a page before sign-in', () => {
    expect(sessionRedirect(401, 'unauthenticated', '/sign-in')).toBeUndefined();
    expect(sessionRedirect(401, 'unauthenticated', '/sign-in/mfa?x=1')).toBeUndefined();
    expect(sessionRedirect(403, 'password_change_required', '/enrol/password')).toBeUndefined();
    expect(sessionRedirect(401, 'session_expired', '/signed-out')).toBeUndefined();
    expect(sessionRedirect(401, 'session_expired', '/invite/abc')).toBeUndefined();
  });

  it('treats a look-alike path as an ordinary page', () => {
    expect(sessionRedirect(401, 'unauthenticated', '/sign-in-log')?.to).toBe(SIGN_IN_PATH);
    expect(sessionRedirect(401, 'unauthenticated', '/enrolment')?.next).toBe('/enrolment');
  });
});

describe('safeReturnPath', () => {
  it('accepts a path on this console only', () => {
    expect(safeReturnPath('/members?x=1')).toBe('/members?x=1');
    expect(safeReturnPath('//evil.example')).toBeUndefined();
    expect(safeReturnPath('/\\evil.example')).toBeUndefined();
    expect(safeReturnPath('https://evil.example')).toBeUndefined();
    expect(safeReturnPath('members')).toBeUndefined();
    expect(safeReturnPath('/\t/evil.example')).toBeUndefined();
    expect(safeReturnPath('/\n/evil.example')).toBeUndefined();
    expect(safeReturnPath('/a b')).toBeUndefined();
    expect(safeReturnPath('/a\u0000b')).toBeUndefined();
    expect(safeReturnPath('/sign-in')).toBeUndefined();
    expect(safeReturnPath(undefined)).toBeUndefined();
  });
});

describe('needsSession', () => {
  it('guards every page except the pages before sign-in and the component gallery', () => {
    expect(needsSession('/overview')).toBe(true);
    expect(needsSession('/account/security')).toBe(true);
    expect(needsSession('/_designs')).toBe(true);
    expect(needsSession('/_design')).toBe(false);
    expect(needsSession('/sign-in/mfa')).toBe(false);
    expect(needsSession('/enrol/password')).toBe(false);
    expect(needsSession('/invite/abc')).toBe(false);
    expect(needsSession('/signed-out')).toBe(false);
  });
});
