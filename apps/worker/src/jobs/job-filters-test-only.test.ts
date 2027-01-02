import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';

// P-1462: `createBillingTrialReminder`, `createWebhooksRetry`, `createInvoicesRender` and
// `createAdminGrantsExpireAudit` take test-only filters (`onlyUsers`, `onlyEvents`,
// `onlyDisputes`, `onlyIds`). No source of the worker may pass them: the jobs are wired without
// them and nothing reads them from env or config.

const FACTORIES =
  /(createBillingTrialReminder|createWebhooksRetry|createInvoicesRender|createAdminGrantsExpireAudit)\(/g;
const FILTERS = /\bonly(Users|Events|Disputes|Ids)\b/;

/** The argument text of each call of a factory in `text`: from its `(` to the matching `)`. */
const callsIn = (text: string) => {
  const calls: string[] = [];
  for (const match of text.matchAll(FACTORIES)) {
    let depth = 0;
    const start = match.index + match[0].length - 1;
    for (let i = start; i < text.length; i += 1) {
      if (text[i] === '(') depth += 1;
      else if (text[i] === ')' && (depth -= 1) === 0) {
        calls.push(text.slice(start, i + 1));
        break;
      }
    }
  }
  return calls;
};

describe('the job factories’ filters are for tests only', () => {
  test('no worker source outside tests passes one to the job factories', async () => {
    const root = new URL('../', import.meta.url).pathname;
    const passing: string[] = [];
    let calls = 0;
    for await (const file of new Glob('**/*.ts').scan({ cwd: root })) {
      if (file.endsWith('.test.ts')) continue;
      for (const call of callsIn(await Bun.file(`${root}${file}`).text())) {
        calls += 1;
        if (FILTERS.test(call)) passing.push(file);
      }
    }
    // The four production jobs are built here, so the check has calls to look at.
    expect(calls).toBeGreaterThanOrEqual(4);
    expect(passing).toEqual([]);
  });
});
