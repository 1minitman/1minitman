import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// P-0971 (TRX-746): the `launch:audit` command as the owner runs it, and the coordinator's rule
// (24 Dec 2026) that the worker's audit.verify_chain and this audit walk the chain with the same
// function: two copies of a tamper check would drift.

const API = join(import.meta.dir, '../..');
const REPO = join(API, '../..');
const EXAMPLE = join(API, 'launch-audit.expect.example.json');
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

const run = (env: Record<string, string>, args: string[]) => {
  const child = Bun.spawnSync(['bun', 'src/cli/launch-audit.ts', ...args], {
    cwd: API,
    // Only what the command needs: no other variable from this shell reaches it.
    env: { PATH: process.env.PATH ?? '', ...env },
  });
  return { code: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString() };
};

describe('launch:audit (P-0971)', () => {
  test('without a database address or an expectations file it does not run (exit 2)', () => {
    expect(run({}, ['--expect', EXAMPLE]).code).toBe(2);
    expect(run({ LAUNCH_AUDIT_DATABASE_URL: 'postgres://x@127.0.0.1:1/none' }, []).code).toBe(2);
  });

  test('an expectations file that is not valid is refused (exit 2)', () => {
    const bad = join(API, 'package.json');
    const result = run({ LAUNCH_AUDIT_DATABASE_URL: 'postgres://x@127.0.0.1:1/none' }, [
      '--expect',
      bad,
    ]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('not a valid expectations file');
  });

  test.skipIf(!ownerUrl)('against a database: one PASS or FAIL line per check, exit 0 or 1', () => {
    const result = run({ LAUNCH_AUDIT_DATABASE_URL: ownerUrl ?? '' }, ['--expect', EXAMPLE]);
    const lines = result.out.split('\n').filter((line) => /^(PASS|FAIL) {2}/.test(line));
    expect(lines).toHaveLength(7);
    // Bun 1.5 types exitCode as number | null (null: killed by a signal), which is neither 0 nor 1.
    expect([0, 1]).toContain(result.code ?? -1);
    expect(result.out).toMatch(/launch audit: (all passed|\d+ failed)/);
  });

  test('the worker and the audit walk the chain with the one shared function', () => {
    const worker = readFileSync(join(REPO, 'apps/worker/src/jobs/audit-verify-chain.ts'), 'utf8');
    const audit = readFileSync(join(API, 'src/cli/launch-audit/checks.ts'), 'utf8');
    for (const source of [worker, audit]) {
      expect(source).toContain("from '@1minitman/db'");
      expect(source).toContain('walkAuditChain(sql, {');
      // Neither recomputes a row hash itself: only packages/db/src/audit-chain.ts does.
      expect(source).not.toContain('admin_audit_row_hash(a.prev_hash');
      expect(source).not.toContain('FROM admin_audit_log a');
    }
    const shared = readFileSync(join(REPO, 'packages/db/src/audit-chain.ts'), 'utf8');
    expect(shared).toContain('admin_audit_row_hash(a.prev_hash, to_jsonb(a)) = a.row_hash');
  });
});
