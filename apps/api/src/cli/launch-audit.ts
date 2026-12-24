import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { LaunchExpectationsSchema, runLaunchAudit } from './launch-audit/checks';

// Launch-state audit (MOD-19-QA-06; P-0971, TRX-746): the database checks of MOD-19 section 3.1
// and its exit gate. Run by the owner against the database they choose (production for QA-06):
//
//   cp apps/api/launch-audit.expect.example.json ~/launch-audit.expect.json   # then confirm it
//   LAUNCH_AUDIT_DATABASE_URL=postgres://… \
//   pnpm --filter @1minitman/api launch:audit --expect ~/launch-audit.expect.json
//
// The address comes from the shell (the password manager), never a file. Every read runs in one
// READ ONLY transaction: the audit writes nothing, whatever the login may do. Exit 0 all passed,
// 1 a check failed, 2 the audit could not run.

const url = process.env.LAUNCH_AUDIT_DATABASE_URL?.trim();
const flag = process.argv.indexOf('--expect');
const expectPath = flag >= 0 ? process.argv[flag + 1] : undefined;
if (!url || !expectPath) {
  console.error(
    'launch audit: set LAUNCH_AUDIT_DATABASE_URL and pass --expect <file> (see apps/api/launch-audit.expect.example.json)',
  );
  process.exit(2);
}

const parsed = LaunchExpectationsSchema.safeParse(JSON.parse(readFileSync(expectPath, 'utf8')));
if (!parsed.success) {
  console.error(`launch audit: ${expectPath} is not a valid expectations file`);
  for (const issue of parsed.error.issues)
    console.error(`  ${issue.path.join('.')}: ${issue.message}`);
  process.exit(2);
}

const sql = postgres(url, {
  max: 1,
  onnotice: () => {},
  connection: { application_name: 'launch-audit' },
});
try {
  const results = await runLaunchAudit(sql, parsed.data);
  for (const { name, ok, detail } of results) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${detail})`);
  }
  const failures = results.filter((r) => !r.ok).length;
  console.log(failures === 0 ? 'launch audit: all passed' : `launch audit: ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (error) {
  console.error(`launch audit: could not run (${(error as { code?: string }).code ?? 'error'})`);
  process.exitCode = 2;
} finally {
  await sql.end();
}
