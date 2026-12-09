import postgres from 'postgres';
import { databaseEnv, legalDraftsRefusal, seedLegalDrafts } from '../legal-drafts';

// Seeds the placeholder Terms, Privacy and Guidelines (draft 0.9, English) on a local or CI
// database (../legal-drafts.ts). `pnpm dev` and CI run it after the roles. Refuses production and
// any hosted environment. Idempotent.
const url = process.env.DATABASE_MIGRATION_URL;
if (!url) {
  console.error('DATABASE_MIGRATION_URL is not set. Copy .env.example to .env.development first.');
  process.exit(1);
}

const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  const refusal = legalDraftsRefusal({
    appEnv: process.env.APP_ENV,
    url,
    databaseEnv: await databaseEnv(sql),
  });
  if (refusal) {
    console.error(refusal);
    process.exitCode = 1;
  } else {
    const added = await seedLegalDrafts(sql);
    console.log(
      `legal placeholders ready (terms, privacy, guidelines; draft 0.9, en; ${added} added)`,
    );
  }
} finally {
  await sql.end();
}
