import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// P-1101: the app's Metro resolves `@hono/zod-openapi` to the contracts' client entry, which
// offers only `z` (with a no-op `.openapi()`). Server code reached from the app (the contract
// routes, `createRoute`, Hono itself) would then break only in the built bundle, never in Jest,
// so these imports are refused here.
const SRC = join(__dirname, '..');
const REFUSED = ["'@1minitman/contracts/routes'", "'@hono/zod-openapi'", "'hono'", "'hono/"];

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') || name.endsWith('.tsx') ? [path] : [];
  });

test('no app file imports the contract routes, @hono/zod-openapi or Hono', () => {
  const files = sources(SRC).filter((path) => !path.endsWith('bundle-guards.test.ts'));
  // A positive control: the scan reads the app, and finds its contracts imports.
  expect(files.length).toBeGreaterThan(100);
  expect(files.some((path) => readFileSync(path, 'utf8').includes("'@1minitman/contracts'"))).toBe(
    true,
  );
  const offending = files.filter((path) => {
    const text = readFileSync(path, 'utf8');
    return REFUSED.some((spec) => text.includes(`from ${spec}`) || text.includes(`import ${spec}`));
  });
  expect(offending.map((path) => path.slice(SRC.length + 1))).toEqual([]);
});
