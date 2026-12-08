import type { AdminMe } from '@1minitman/contracts';
import { describe, expect, it } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import {
  forgetSession,
  freshRecoveryCodes,
  pendingSetupPath,
  pendingSignIn,
  setFreshRecoveryCodes,
  setPendingSignIn,
} from './session';
import { FACTOR_ENROLMENT_PATH, PASSWORD_CHANGE_PATH } from './session-redirect';

const me = (change: {
  password_set?: boolean;
  must_add_factor?: boolean;
  password_change_required?: boolean;
}) =>
  ({
    admin: { password_change_required: change.password_change_required ?? false },
    enrolment: {
      password_set: change.password_set ?? true,
      must_add_factor: change.must_add_factor ?? false,
    },
  }) as AdminMe;

describe('pendingSetupPath', () => {
  it('lets a finished session use the console', () => {
    expect(pendingSetupPath(me({}))).toBeUndefined();
  });

  it('asks for the password first, then the factor', () => {
    expect(pendingSetupPath(me({ password_set: false, must_add_factor: true }))).toBe(
      PASSWORD_CHANGE_PATH,
    );
    expect(pendingSetupPath(me({ must_add_factor: true }))).toBe(FACTOR_ENROLMENT_PATH);
    expect(pendingSetupPath(me({ password_change_required: true }))).toBe(PASSWORD_CHANGE_PATH);
  });
});

describe('forgetSession', () => {
  it('drops the pending sign-in, the fresh recovery codes and the cached session', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(['me'], me({}));
    setFreshRecoveryCodes(['AAAAA-BBBBB']);
    setPendingSignIn({ email: 'ada@console.test', challenge: {} as never, next: undefined });
    forgetSession(queryClient);
    expect(freshRecoveryCodes()).toBeUndefined();
    expect(pendingSignIn()).toBeUndefined();
    expect(queryClient.getQueryData(['me'])).toBeUndefined();
  });
});
