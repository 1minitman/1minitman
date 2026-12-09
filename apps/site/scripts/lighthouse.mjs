// Runs Lighthouse CI on the built website (MOD-00-OPS-05, REP-016): the budgets of
// 1MM-STD-01 §4.2 are in lighthouserc.json. The site is served by e2e/serve.mjs, with its real
// headers, and measured in the Chromium that Playwright installed, so every machine and the CI
// job use the same browser build rather than whichever Chrome happens to be on the machine.
//   pnpm --filter @1minitman/site lighthouse     (after a build)
// Chromium runs without its sandbox (lighthouserc.json), as it does under Playwright: the CI
// runner does not let an unpacked browser create the sandbox, and the only page loaded is ours.
// Reports are written to apps/site/.lighthouseci (not committed).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const site = fileURLToPath(new URL('..', import.meta.url));
const chrome = chromium.executablePath();
if (!existsSync(chrome)) {
  console.error(
    `No test browser at ${chrome}: run "pnpm --filter @1minitman/site exec playwright install chromium" first.`,
  );
  process.exit(2);
}
if (!existsSync(new URL('../dist/index.html', import.meta.url))) {
  console.error('apps/site/dist is missing: build the website first.');
  process.exit(2);
}

const env = { ...process.env, CHROME_PATH: chrome };
for (const step of ['collect', 'assert']) {
  const { status } = spawnSync('lhci', [step, '--config=lighthouserc.json'], {
    cwd: site,
    env,
    stdio: 'inherit',
  });
  if (status !== 0) process.exit(status ?? 1);
}
