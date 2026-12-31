import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

// P-1358 (TRX-1133): MainActivity launches `singleTop`, so a member coming back from their bank's
// app (3-D Secure) through the launcher icon does not close Google Play's purchase screen. Expo's
// scheme plugin adds the `oneminitman` links only to a `singleTask` activity, so the order matters.
// This runs the whole Android manifest chain as `expo prebuild` does (Expo's own plugins included,
// in memory, nothing written) and checks that MainActivity ends `singleTop` and still takes the
// app's links. It runs in its own Node process: Expo's prebuild tools do not load under jest-expo.

type Activity = {
  name: string;
  launchMode: string | null;
  filters: { actions: string[]; categories: string[]; schemes: (string | null)[] }[];
};

const projectRoot = join(__dirname, '../..');

const INTROSPECT = `
const req = require('node:module').createRequire(process.cwd() + '/');
const { getPrebuildConfigAsync } = req('@expo/prebuild-config');
const { compileModsAsync } = req('@expo/config-plugins');
(async () => {
  const projectRoot = process.cwd();
  const { exp } = await getPrebuildConfigAsync(projectRoot, { platforms: ['android'] });
  const out = await compileModsAsync(exp, {
    projectRoot, platforms: ['android'], introspect: true, assertMissingModProviders: false,
  });
  const names = (list) => (list || []).map((x) => x.$['android:name']);
  const activities = out._internal.modResults.android.manifest.manifest.application
    .flatMap((application) => application.activity || [])
    .map((a) => ({
      name: a.$['android:name'],
      launchMode: a.$['android:launchMode'] ?? null,
      filters: (a['intent-filter'] || []).map((f) => ({
        actions: names(f.action),
        categories: names(f.category).sort(),
        schemes: (f.data || []).map((d) => d.$['android:scheme'] ?? null),
      })),
    }));
  process.stdout.write(JSON.stringify(activities));
})().catch((error) => { process.stderr.write(String(error)); process.exit(1); });
`;

const activitiesFor = (appEnv: string): Activity[] => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    APP_ENV: appEnv,
    // Hosted builds need their own identifiers: made-up ones for the test.
    APP_IOS_BUNDLE_ID: 'com.example.test',
    APP_ANDROID_PACKAGE: 'com.example.test',
  };
  delete env.EAS_BUILD;
  const out = execFileSync(process.execPath, ['-e', INTROSPECT], {
    cwd: projectRoot,
    env,
    encoding: 'utf8',
    timeout: 120_000,
  });
  return JSON.parse(out) as Activity[];
};

describe('Android MainActivity launch mode (P-1358)', () => {
  test.each(['local', 'production'])(
    '%s: MainActivity is singleTop and still opens oneminitman links',
    (appEnv) => {
      const mains = activitiesFor(appEnv).filter((a) => a.name === '.MainActivity');
      expect(mains).toHaveLength(1);
      const main = mains[0]!;
      expect(main.launchMode).toBe('singleTop');
      const views = main.filters.filter((f) => f.actions.includes('android.intent.action.VIEW'));
      expect(views).toEqual([
        {
          actions: ['android.intent.action.VIEW'],
          categories: ['android.intent.category.BROWSABLE', 'android.intent.category.DEFAULT'],
          schemes: ['oneminitman'],
        },
      ]);
      // The launcher entry stays.
      expect(main.filters.some((f) => f.actions.includes('android.intent.action.MAIN'))).toBe(true);
    },
    150_000,
  );
});
