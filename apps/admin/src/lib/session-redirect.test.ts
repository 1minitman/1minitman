import { describe, expect, it } from 'vitest';
import { PASSWORD_CHANGE_PATH, SIGN_IN_PATH, sessionRedirect } from './session-redirect';

describe('sessionRedirect', () => {
  it('sends a missing or expired session to sign-in', () => {
    expect(sessionRedirect(401, 'unauthenticated', '/members')).toBe(SIGN_IN_PATH);
    expect(sessionRedirect(401, 'session_expired', '/overview')).toBe(SIGN_IN_PATH);
  });

  it('sends a required password change to the password screen', () => {
    expect(sessionRedirect(403, 'password_change_required', '/members')).toBe(PASSWORD_CHANGE_PATH);
  });

  it('leaves every other answer alone', () => {
    expect(sessionRedirect(403, 'forbidden', '/members')).toBeUndefined();
    expect(sessionRedirect(401, 'step_up_required', '/members')).toBeUndefined();
    expect(sessionRedirect(401, undefined, '/members')).toBeUndefined();
    expect(sessionRedirect(200, 'unauthenticated', '/members')).toBeUndefined();
    expect(sessionRedirect(403, 'unauthenticated', '/members')).toBeUndefined();
  });

  it('never redirects from a page before sign-in', () => {
    expect(sessionRedirect(401, 'unauthenticated', '/sign-in')).toBeUndefined();
    expect(sessionRedirect(401, 'unauthenticated', '/sign-in/mfa')).toBeUndefined();
    expect(sessionRedirect(403, 'password_change_required', '/enrol/password')).toBeUndefined();
    expect(sessionRedirect(401, 'session_expired', '/signed-out')).toBeUndefined();
  });
});
