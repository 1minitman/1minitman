// Checks that the design gallery (admin spec A01: staging and local only) is absent from a
// build for any other environment, and present in a staging build so the check cannot pass
// by accident. Run from apps/admin: `pnpm check:production-bundle`.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Written only in the gallery's own code (the page frame and the sample files).
const MARKERS = ['apps/admin /_design', 'A-A01a-Foundations'];
const SAMPLE_FILE = /sample-(photo|voice)/;

const filesUnder = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(join(directory, entry.name)) : [join(directory, entry.name)],
  );

const galleryIn = (environment) => {
  const outDir = mkdtempSync(join(tmpdir(), 'admin-bundle-'));
  try {
    execFileSync(
      'pnpm',
      ['exec', 'vite', 'build', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'error'],
      {
        stdio: 'inherit',
        env: { ...process.env, VITE_API_URL: 'http://localhost:4000', VITE_APP_ENV: environment },
      },
    );
    return filesUnder(outDir).filter(
      (file) =>
        SAMPLE_FILE.test(file) ||
        (/\.(js|css|html)$/.test(file) &&
          MARKERS.some((marker) => readFileSync(file, 'utf8').includes(marker))),
    );
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
};

let failed = false;
for (const environment of ['production', 'demo', '']) {
  const found = galleryIn(environment);
  if (found.length > 0) {
    failed = true;
    console.error(`production-bundle: a "${environment}" build contains the design gallery:`);
    for (const file of found) console.error(`  ${file.split('/').slice(-2).join('/')}`);
  }
}
if (galleryIn('staging').length === 0) {
  failed = true;
  console.error('production-bundle: a "staging" build does not contain the design gallery.');
}
if (failed) process.exit(1);
console.log('production-bundle: the design gallery is in staging builds only');
