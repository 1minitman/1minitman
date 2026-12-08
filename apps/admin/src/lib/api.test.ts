import { afterEach, describe, expect, it, vi } from 'vitest';

const refusal = () =>
  new Response(JSON.stringify({ reason: 'unauthenticated' }), {
    status: 401,
    headers: { 'content-type': 'application/problem+json' },
  });

describe('session redirect middleware', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('redirects on a 401, and stands down while a route guard reads the session', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(refusal())),
    );
    window.history.replaceState(null, '', '/members');
    const { api, onSessionRedirect, withoutSessionRedirect } = await import('./api');
    const redirect = vi.fn();
    onSessionRedirect(redirect);

    await withoutSessionRedirect(() => api.GET('/admin/v1/me'));
    expect(redirect).not.toHaveBeenCalled();

    await api.GET('/admin/v1/me');
    expect(redirect).toHaveBeenCalledExactlyOnceWith({ to: '/sign-in', next: '/members' });
  });
});
