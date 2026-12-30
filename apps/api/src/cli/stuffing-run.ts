// The staging credential-stuffing run (P-1268, TRX-1042; MOD-19 J17's first leg). The owner runs
// it from their own machine against staging, never an agent and never production
// (infra/README.md, "Staging attack baseline (owner)"):
//
//   railway run --service api --environment staging -- \
//     pnpm --filter @1minitman/api stuffing:run --target https://api-staging.1minitman.com --yes-owner
//       [--past-limiter] [--rate <per second>] [--count <n>] [--no-wait] [--json]
//
// It sends failed password sign-ins for synthetic addresses (`@example.invalid`: no account is
// touched) and reports what `security.detect` made of them, per rule, counts only. Precondition:
// `security.detect.credential_stuffing` is set on staging. Reads go through ADMIN_DATABASE_URL in
// read-only transactions. Exit 0: detected, or not expected (the warnings say why); 1: expected and
// not detected; 2: refused before anything was sent.
import { createDatabase } from '@1minitman/db';
import { loadEnv } from '../config/env';
import { parseRunArgs } from './stuffing-run/guard';
import { formatReport, runStuffing, RunRefused } from './stuffing-run/run';
import { readDetectionsSince, readRunSettings } from './stuffing-run/settings';

const parsed = parseRunArgs(process.argv.slice(2));
if (!parsed.ok) {
  console.error(`stuffing:run: ${parsed.reason}`);
  process.exit(2);
}
const { options } = parsed;
const env = loadEnv(process.env);
if (env.APP_ENV === 'production') {
  console.error('stuffing:run: these settings are production (APP_ENV): refused');
  process.exit(2);
}
const database = createDatabase({
  url: env.ADMIN_DATABASE_URL,
  surface: 'admin',
  appEnv: env.APP_ENV,
  applicationName: 'stuffing-run',
  max: 1,
});
try {
  const report = await runStuffing(
    {
      send: async (body) => {
        const res = await fetch(`${options.target}/v1/auth/password/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-client-platform': 'android' },
          body: JSON.stringify(body),
        });
        await res.body?.cancel();
        return res.status;
      },
      readSettings: () => readRunSettings(database),
      readDetections: (since) => readDetectionsSince(database, since),
      now: () => new Date(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: (line) => console.error(line),
    },
    options,
  );
  console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
  process.exitCode = report.outcome === 'not_detected' ? 1 : 0;
} catch (error) {
  if (!(error instanceof RunRefused)) throw error;
  console.error(`stuffing:run: ${error.message}`);
  process.exitCode = 2;
} finally {
  await database.close();
}
