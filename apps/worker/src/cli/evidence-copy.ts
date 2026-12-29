// Copies evidence's clean copies into the evidence bucket (P-1258, TRX-1032; GAP-MOD04-57), for an
// environment that already holds evidence in `originals`, BEFORE `R2_BUCKET_EVIDENCE` is set on
// its API and worker. The owner runs it with the worker's settings:
//
//   pnpm --filter @1minitman/worker evidence:copy --bucket <evidence bucket> [--apply] [--manifest <file>]
//
// A dry run unless `--apply`: it lists what it would copy. With `--apply` it copies, never moves:
// every copy is written with its SHA-256 (the store checks it) and read back and compared. The
// manifest (JSON lines: key, outcome, sha256, bytes; keys hold internal ids, no names or content)
// is written to `--manifest`, default `evidence-copy-<time>.jsonl` in the working directory. Exit
// 0 when nothing conflicted or mismatched. Running it again copies only what is still missing.
// Deleting the old copies from `originals` is a separate step, chosen later under the retention
// rules; until then every evidence delete removes both.
//
// Settings, named as in `.env.example`: WORKER_DATABASE_URL (read only here), APP_ENV, the R2
// account or endpoint, the media token and bucket names, and R2_EVIDENCE_* when the evidence bucket
// has its own token. `--bucket` must name the bucket R2_BUCKET_EVIDENCE will hold.
import { createDatabase } from '@1minitman/db';
import { appendFileSync, writeFileSync } from 'node:fs';
import { copyEvidence, evidenceKeys } from '../evidence/copy';
import { mediaStorageFromEnv } from '../media/settings';
import { loadEnv } from '../config/env';

const usage = (problem: string): never => {
  console.error(
    `usage: evidence:copy --bucket <evidence bucket> [--apply] [--manifest <file>]\n${problem}`,
  );
  process.exit(2);
};

const args = process.argv.slice(2);
let bucket = '';
let apply = false;
let manifest = `evidence-copy-${new Date().toISOString().replaceAll(':', '-')}.jsonl`;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--bucket') bucket = args[(i += 1)] ?? '';
  else if (args[i] === '--apply') apply = true;
  else if (args[i] === '--manifest') manifest = args[(i += 1)] ?? '';
  else usage(`unknown argument: ${args[i]}`);
}
if (!bucket) usage('--bucket is required: the evidence bucket R2_BUCKET_EVIDENCE will name');
if (!manifest) usage('--manifest needs a file name');

const env = loadEnv(process.env);
const storage = mediaStorageFromEnv({ ...env, R2_BUCKET_EVIDENCE: bucket });
if (!storage.ok) usage(`storage is not configured: set ${storage.missing.join(', ')}`);
if (!storage.ok) process.exit(2);
const source = storage.targets.originals;
const destination = storage.evidence!.originals;
if (destination.bucket === source.bucket) usage('--bucket must differ from R2_BUCKET_ORIGINALS');

const database = createDatabase({
  url: env.WORKER_DATABASE_URL,
  surface: 'worker',
  appEnv: env.APP_ENV,
  applicationName: 'evidence-copy',
  max: 1,
});
try {
  const keys = await evidenceKeys(database);
  writeFileSync(manifest, '');
  const counts = await copyEvidence(keys, {
    source,
    destination,
    apply,
    onEntry: (entry) => appendFileSync(manifest, `${JSON.stringify(entry)}\n`),
  });
  console.log(
    JSON.stringify({
      mode: apply ? 'apply' : 'dry-run',
      from: source.bucket,
      to: destination.bucket,
      keys: keys.length,
      ...counts,
      manifest,
    }),
  );
  process.exitCode = counts.conflict + counts.mismatch > 0 ? 1 : 0;
} finally {
  await database.close();
}
