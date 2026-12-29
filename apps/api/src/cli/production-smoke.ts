import { runProductionSmoke } from './production-smoke/checks';
import { productionTarget } from './production-smoke/guard';

// Production smoke check (P-1257, TRX-1031): the read-only half of the staging smoke
// (`staging-smoke.ts`, MOD-00-OPS-02) and the public answers read against their contracts. Every
// request is a GET; it signs nobody in, writes nothing, sends nothing and reads no secret. Run by
// the owner after a production deploy, and only when named twice:
//
//   SMOKE_TARGET=production \
//   PRODUCTION_API_URL=https://<production api host> \
//   PRODUCTION_ORIGIN_URL=<terraform output api_origin_url, envs/production> \
//   pnpm smoke:production --production
//
// The API and the worker must report SMOKE_EXPECTED_VERSION, else GITHUB_SHA; with neither, any
// version passes. Anything else (no SMOKE_TARGET, no --production, a local, reserved, IP or
// staging host) is refused before any request, with exit code 2. If `/health` does not say
// `production`, nothing else is asked. Wiring it into the deploy is a separate owner item.

const target = productionTarget({ env: process.env, argv: process.argv.slice(2) });
if (!target.ok) {
  console.error(`production smoke: refused: ${target.reason} (infra/README.md, "Smoke check")`);
  process.exit(2);
}

const results = await runProductionSmoke({
  apiUrl: target.apiUrl,
  originUrl: target.originUrl,
  expectedVersion: target.expectedVersion,
});

for (const { name, ok, detail } of results) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${detail})`);
}
const failures = results.filter((r) => !r.ok).length;
console.log(
  failures === 0 ? 'production smoke: all passed' : `production smoke: ${failures} failed`,
);
process.exit(failures === 0 ? 0 : 1);
