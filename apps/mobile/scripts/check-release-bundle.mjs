// The dev session hand-off is not in a release bundle (P-0667, TRX-447).
//   pnpm --filter @1minitman/mobile check:release-bundle                 (iOS and Android)
//   pnpm --filter @1minitman/mobile check:release-bundle -- --platform ios
//
// `src/dev/session-handoff.ts` signs a simulator in with a refresh token from the local member
// seed. It is loaded only inside `if (__DEV__ && appInfo.env === 'local')` in
// `src/app/+native-intent.tsx`, which Metro folds away in a release build. This script proves it
// on real bundles, for each platform:
//
// 1. a release export (`expo export`, minified, `__DEV__` false), made with APP_ENV=local so only
//    `__DEV__` can be what removes the module, must contain none of the hand-off's strings;
// 2. a development export (`--dev`) of the same app must contain the marker. It is the control:
//    without it, a renamed marker would make step 1 pass while proving nothing.
//
// The exports are JavaScript (`--no-bytecode`) so the strings can be read, go to a temporary
// folder that is removed afterwards, and load no .env file (EXPO_NO_DOTENV): the only settings are
// the ones set below. Wiring this into the Mobile health workflow is an owner item (GAP-MOD00-96).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** In `src/dev/session-handoff.ts` (DEV_SESSION_MARKER) and nowhere else in the app. */
export const MARKER = 'dev-session-handoff:P-0667';

/** Strings of the hand-off a release bundle must not contain. */
export const FORBIDDEN = [MARKER, 'dev-session'];

export const PLATFORMS = ['ios', 'android'];

/** Every JavaScript file under `dir`, with its contents. */
export const bundleFiles = (dir) => {
  const found = [];
  const walk = (at) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.js')) found.push({ path, text: readFileSync(path, 'utf8') });
    }
  };
  walk(dir);
  return found;
};

/**
 * What is wrong with an export, or nothing. A release export must have JavaScript and none of the
 * forbidden strings; a development export must have the marker.
 */
export const problemsOf = (files, kind) => {
  if (files.length === 0) return ['the export has no JavaScript bundle'];
  if (kind === 'dev') {
    return files.some((f) => f.text.includes(MARKER))
      ? []
      : [`the development bundle lacks ${MARKER}, so the release check would prove nothing`];
  }
  const problems = [];
  for (const file of files)
    for (const text of FORBIDDEN)
      if (file.text.includes(text)) problems.push(`${file.path} contains "${text}"`);
  return problems;
};

const exportBundle = (appDir, platform, dev) => {
  const out = mkdtempSync(join(tmpdir(), `release-bundle-${platform}-`));
  const args = ['expo', 'export', '--platform', platform, '--output-dir', out, '--no-bytecode'];
  if (dev) args.push('--dev');
  const result = spawnSync('pnpm', ['exec', ...args], {
    cwd: appDir,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      CI: '1',
      EXPO_NO_DOTENV: '1',
      EXPO_NO_TELEMETRY: '1',
      APP_ENV: 'local',
      EXPO_PUBLIC_API_URL: 'http://localhost:3000',
    },
  });
  if (result.status !== 0) {
    rmSync(out, { recursive: true, force: true });
    throw new Error(
      `expo export (${platform}, ${dev ? 'dev' : 'release'}) failed:\n${result.stderr}`,
    );
  }
  return out;
};

const main = (argv) => {
  const at = argv.indexOf('--platform');
  const platforms = at >= 0 ? [argv[at + 1]] : PLATFORMS;
  if (!platforms.every((p) => PLATFORMS.includes(p))) {
    console.error(`--platform takes ${PLATFORMS.join(' or ')}`);
    return 2;
  }
  const appDir = resolve(fileURLToPath(import.meta.url), '../..');
  let failed = false;
  for (const platform of platforms) {
    for (const kind of ['dev', 'release']) {
      const out = exportBundle(appDir, platform, kind === 'dev');
      try {
        const files = bundleFiles(out);
        const bytes = files.reduce((sum, f) => sum + f.text.length, 0);
        const problems = problemsOf(files, kind);
        const verdict = problems.length === 0 ? 'ok' : 'FAILED';
        console.log(`${platform} ${kind}: ${files.length} file(s), ${bytes} bytes: ${verdict}`);
        for (const problem of problems) console.error(`  ${problem}`);
        failed ||= problems.length > 0;
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    }
  }
  console.log(
    failed
      ? 'The dev session hand-off is not proven absent from release bundles.'
      : `Release bundles (${platforms.join(', ')}) have no dev session hand-off; development bundles do.`,
  );
  return failed ? 1 : 0;
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
