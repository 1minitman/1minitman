import postgres from 'postgres';
import { readServerFacts, serverFactProblems } from '../server-facts';

// `pnpm --filter @1minitman/db server-facts [--json]` (P-0990, TRX-765): the database server's
// facts and what is wrong with them (`../server-facts.ts`). Reads only. `pnpm check:rc` calls it
// with --json for the release candidate's record. Exit 1 when a fact is wrong, 2 when the server
// cannot be read.

const url = process.env.DATABASE_MIGRATION_URL;
if (!url) {
  console.error('DATABASE_MIGRATION_URL is not set.');
  process.exit(2);
}
const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  const facts = await readServerFacts(sql);
  const problems = serverFactProblems(facts);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ facts, problems }));
  } else {
    console.log(`PostgreSQL ${facts.version}`);
    for (const [name, version] of Object.entries(facts.extensions)) {
      console.log(`  extension ${name} ${version}`);
    }
    for (const problem of problems) console.log(`PROBLEM: ${problem}`);
    if (problems.length === 0) console.log('as the schema needs');
  }
  process.exitCode = problems.length === 0 ? 0 : 1;
} catch (error) {
  console.error(`the server could not be read: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 2;
} finally {
  await sql.end();
}
