import type * as SessionHandoff from '@/dev/session-handoff';
import { appInfo } from '@/lib/app-info';

/**
 * Every link the system opens the app with passes through here (Expo Router's native intent).
 * Links go on unchanged, except in a development build made with APP_ENV=local, where the local
 * member seed's `dev-session` link signs the simulator in (P-0667, `src/dev/session-handoff.ts`).
 *
 * The `__DEV__ &&` test must stay first and the module must stay a `require` inside it: a release
 * build has `__DEV__` false, Metro folds the branch away before it collects dependencies, and the
 * hand-off module is not in the bundle (`scripts/check-release-bundle.mjs` checks this).
 */
export async function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  if (__DEV__ && appInfo.env === 'local') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- must be dropped from release bundles
    const handoff = require('@/dev/session-handoff') as typeof SessionHandoff;
    try {
      const redirect = await handoff.takeDevSession(path);
      if (redirect !== null) return redirect;
    } catch {
      // A hand-off that fails leaves the app where it was; the token is not passed on.
      return '/';
    }
  }
  return path;
}
