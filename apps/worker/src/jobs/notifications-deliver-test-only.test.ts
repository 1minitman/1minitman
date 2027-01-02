import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';

// P-1461: `DeliverJobDeps.only` narrows the job's fan-out, Resend, Twilio status (P-1490) and
// trusted-contact steps to given rows, for tests only. No source of the worker may set it: the job
// is wired without it and nothing reads it from env or config.

describe('DeliverJobDeps.only is for tests only', () => {
  test('no worker source outside tests names its keys, beyond its own definition', async () => {
    const root = new URL('../', import.meta.url).pathname;
    const naming: string[] = [];
    for await (const file of new Glob('**/*.ts').scan({ cwd: root })) {
      if (file.endsWith('.test.ts') || file === 'jobs/notifications-deliver.ts') continue;
      const text = await Bun.file(`${root}${file}`).text();
      if (/\b(broadcastIds|resendEventIds|trustedMessageIds|twilioStatusEventIds)\b/.test(text))
        naming.push(file);
    }
    expect(naming).toEqual([]);
  });

  test('the job reads `only` in its own file and nowhere else sets it', async () => {
    const root = new URL('../', import.meta.url).pathname;
    const job = await Bun.file(`${root}jobs/notifications-deliver.ts`).text();
    expect(job).toContain('deps.only?.broadcastIds');
    const wiring: string[] = [];
    for await (const file of new Glob('**/*.ts').scan({ cwd: root })) {
      if (file.endsWith('.test.ts') || file === 'jobs/notifications-deliver.ts') continue;
      const text = await Bun.file(`${root}${file}`).text();
      if (/createNotificationsDeliver\(\{[^)]*\bonly\s*:/s.test(text)) wiring.push(file);
    }
    expect(wiring).toEqual([]);
  });
});
