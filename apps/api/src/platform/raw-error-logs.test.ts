import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * P-1328 (TRX-1102): a log line never carries a caught error's raw message, which can quote a row,
 * a request or a vendor's answer (1MM-STD-14 section 16 rule 10). Log `errorLabel(error)` from
 * `./logger` instead: the driver code in the `cause` chain, else the error's name. This test reads
 * every source file under `src/` (tests and test support left out) and fails on a logger call
 * (`.debug(`, `.info(`, `.warn(`, `.error(`, with or without `?.`) whose arguments hold `.message`,
 * `String(<error>)` or a bare `error`/`err`/`caught` field (the whole error, whose message the
 * logger would write). `console.*` calls are left out: a command-line tool's output to the person
 * running it. The worker has the same test (`apps/worker/src/platform/raw-error-logs.test.ts`);
 * apps never import each other.
 */

const SRC = join(import.meta.dir, '..');

/** A logger method call: `.warn(`, `?.warn(`, `.warn?.(`. Literal alternatives, no backtracking. */
const CALL = /\.(?:debug|info|warn|error)(?:\?\.)?\(/g;
const RAW: readonly [string, RegExp][] = [
  ['.message', /\.message\b/],
  ['String(error)', /\bString\((?:e|err|error|caught|reason|result\.reason)\)/],
  ['whole error', /[{,]\s*(?:err|error|caught)\s*[,}]/],
];

/**
 * Calls that may stay, each with its reason, by `file › first words of the call's arguments`.
 */
const ALLOWED = new Set<string>([
  // The request error handler's `unhandled error` line (P-0468): `errorSummary` gives no message
  // for a failed query or a driver error (only the driver code and the cause's class), and the
  // message of any other unexpected error, which the logger's backstop then scrubs. A change to
  // what that line carries is its own decision, not this test's.
  "platform/http/problem.ts › 'unhandled error'",
]);

/** The text between a call's parentheses: the first `(` is already consumed at `from`. */
const argsAt = (src: string, from: number): string => {
  let depth = 1;
  for (let i = from; i < src.length && i < from + 4000; i++) {
    const c = src[i];
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return src.slice(from, i);
  }
  return src.slice(from, from + 4000);
};

const rawErrorLogs = (src: string): { line: number; args: string; why: string }[] => {
  const found: { line: number; args: string; why: string }[] = [];
  for (const call of src.matchAll(CALL)) {
    // `console.*` is a command-line tool's own output to the person who ran it, not the logger.
    if (src.slice(Math.max(0, call.index - 7), call.index) === 'console') continue;
    const start = call.index + call[0].length;
    const args = argsAt(src, start);
    // A quoted string's text is not code: `'support.message.new'` names an event, not an error.
    const code = args.replace(/'[^'\n]*'/g, "''");
    const hit = RAW.find(([, pattern]) => pattern.test(code));
    if (hit) {
      found.push({
        line: src.slice(0, call.index).split('\n').length,
        args: args.replace(/\s+/g, ' ').trim(),
        why: hit[0],
      });
    }
  }
  return found;
};

const sources = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sources(path, out);
    else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.startsWith('test-support')
    ) {
      out.push(path);
    }
  }
  return out;
};

describe('no raw error message in a log line (P-1328, TRX-1102)', () => {
  test('the matcher flags a raw message, String(error) and the whole error, and not a label', () => {
    const flagged = (code: string) => rawErrorLogs(code).map((f) => f.why);
    expect(
      flagged("logger.warn('x', { error: error instanceof Error ? error.message : '' })"),
    ).toEqual(['.message']);
    expect(flagged("deps.logger?.error('x', { error: String(error) })")).toEqual(['String(error)']);
    expect(flagged("deps.warn?.('x', { id, error })")).toEqual(['whole error']);
    expect(flagged("logger.error('x', {\n  error: result.reason.message,\n})")).toEqual([
      '.message',
    ]);
    expect(flagged("logger.warn('x', { error: errorLabel(error) })")).toEqual([]);
    expect(
      flagged("logger.warn('support.message.new not sent', { error: errorLabel(e) })"),
    ).toEqual([]);
    expect(flagged('logger.warn(`x ${error.message}`)')).toEqual(['.message']);
    expect(flagged('console.error(`cli: ${error.message}`)')).toEqual([]);
  });

  test('no logger call under src/ passes a raw error message', () => {
    const found: string[] = [];
    const used = new Set<string>();
    for (const file of sources(SRC)) {
      const rel = relative(SRC, file);
      for (const hit of rawErrorLogs(readFileSync(file, 'utf8'))) {
        const key = `${rel} › ${hit.args.split(',')[0]}`;
        if (ALLOWED.has(key)) {
          used.add(key);
          continue;
        }
        found.push(`${rel}:${hit.line} (${hit.why}): ${hit.args.slice(0, 160)}`);
      }
    }
    expect(found).toEqual([]);
    // An allowance that matches nothing any more is removed, not kept.
    expect([...ALLOWED].filter((key) => !used.has(key))).toEqual([]);
  });
});
