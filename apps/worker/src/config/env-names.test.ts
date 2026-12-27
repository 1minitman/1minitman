import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { loadEnv } from './env';

// P-1132 (TRX-906; P-1130 M3): every environment name the worker reads is in its schema, so it is
// validated at start-up and documented in one place; and no code takes a missing APP_ENV as local.
const SRC = join(import.meta.dir, '..');
/** Process-level names, not service settings: read by tooling and test support only. */
const NOT_SETTINGS = new Set(['PATH', 'CI', 'DATABASE_MIGRATION_URL']);

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    const isTestCode =
      name.includes('.test.') || name.includes('test-support') || name.startsWith('test-');
    return name.endsWith('.ts') && !isTestCode ? [path] : [];
  });

const schemaNames = (): Set<string> => {
  // The parsed object of a minimal valid environment names every key the schema declares.
  const shape = loadEnv({
    APP_ENV: 'local',
    WORKER_DATABASE_URL: 'postgres://w@localhost/db',
    QUEUE_DATABASE_URL: 'postgres://q@localhost/db',
  });
  const text = readFileSync(join(import.meta.dir, 'env.ts'), 'utf8');
  const declared = [...text.matchAll(/^\s{4}([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]!);
  return new Set([...Object.keys(shape), ...declared]);
};

test('every environment name the worker reads is declared in its schema', () => {
  const declared = schemaNames();
  const read = new Map<string, string>();
  for (const path of sources(SRC)) {
    const text = readFileSync(path, 'utf8');
    for (const m of text.matchAll(
      /process\.env\.([A-Z][A-Z0-9_]*)|setting\(env, '([A-Z][A-Z0-9_]*)'\)/g,
    )) {
      read.set(m[1] ?? m[2]!, path.slice(SRC.length + 1));
    }
  }
  // A positive control: the scan finds the reads it is meant to check.
  expect(read.has('APP_ENV')).toBe(true);
  expect(read.has('TWILIO_ACCOUNT_SID')).toBe(true);
  const undeclared = [...read].filter(([name]) => !declared.has(name) && !NOT_SETTINGS.has(name));
  expect(undeclared).toEqual([]);
});

test('no code takes a missing APP_ENV as local (appEnvFromProcess refuses instead)', () => {
  const fallbacks: string[] = [];
  for (const path of sources(SRC)) {
    if (path.endsWith(join('config', 'env.ts'))) continue;
    const text = readFileSync(path, 'utf8');
    if (/APP_ENV['"]?\)?(\?\.trim\(\))?\s*(\?\?|\|\|)\s*'local'/.test(text)) {
      fallbacks.push(path.slice(SRC.length + 1));
    }
  }
  expect(fallbacks).toEqual([]);
});
