/// <reference types="node" />
// This test reads the app's route files from disk (Node's fs, under Jest only).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AUTH_LINKS } from './links';
import { SIGN_IN_LINKS } from './sign-in-links';
import { welcomeLeadsIn } from './welcome-routes';

// P-0658 (GAP-MOD03-91): every shipped link opens a screen that exists, so no button leads nowhere.
const APP = join(__dirname, '../../app');
const GROUPS = ['', '(auth)', '(onboarding)', '(tabs)'];

/** The route file an Expo Router path opens: `name.tsx` or `name/index.tsx`, in any group. */
const routeFile = (route: string): string | null => {
  const path = route.replace(/^\//, '');
  for (const group of GROUPS) {
    for (const file of [`${path}.tsx`, `${path}/index.tsx`]) {
      const candidate = join(APP, group, file);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
};

describe('the auth links (P-0658)', () => {
  it('a signed-out start has a way in, so it opens the welcome flow', () => {
    expect(welcomeLeadsIn()).toBe(true);
  });

  it.each(Object.entries(AUTH_LINKS))(
    'the welcome link %s opens a route that exists (%s)',
    (_, route) => {
      expect(routeFile(route)).not.toBeNull();
    },
  );

  it.each(Object.entries(SIGN_IN_LINKS))(
    'the sign-in link %s opens a route that exists (%s)',
    (_, route) => {
      expect(routeFile(route)).not.toBeNull();
    },
  );

  it('a route that does not exist is caught', () => {
    expect(routeFile('/no-such-screen')).toBeNull();
  });
});
