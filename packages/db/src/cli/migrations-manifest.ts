import { migrationNames, renderMigrationsManifest } from '../migrations-manifest';

// `pnpm db:migrations-manifest`: writes src/generated/migrations.ts from the migrations folder
// (P-1087, TRX-863). Run it after adding a migration; a test fails while the file and the folder
// differ. It reads files only: no database and no environment.
const target = new URL('../generated/migrations.ts', import.meta.url);
const names = migrationNames();
await Bun.write(target, renderMigrationsManifest(names));
console.log(`migrations-manifest: ${names.at(-1)} written to src/generated/migrations.ts`);
