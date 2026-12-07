import { useSessionStore } from './session';

describe('session', () => {
  it('starts signed out, holds the access token in memory and forgets it on clear', () => {
    expect(useSessionStore.getState().accessToken).toBeNull();
    useSessionStore.getState().setAccessToken('access-token');
    expect(useSessionStore.getState().accessToken).toBe('access-token');
    useSessionStore.getState().clear();
    expect(useSessionStore.getState().accessToken).toBeNull();
  });
});
