import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { createApp } from '../../app';
import { testAppDeps } from '../../platform/observability/test-support';

// MOD-06 rule 25 (P-0966, TRX-741), the disabled path: while `verification.carrier_check` is off
// (seeded off; packages/db schema/seeds.test.ts) no carrier row is written and GD1 is unreachable.
// The carrier check itself is MOD-06-API-09, deferred by DEC-022 (GAP-MOD06-10); this test fails
// the day a writer, a route or a GD1 screen lands without that task.
const REPO = new URL('../../../../../', import.meta.url).pathname;

const sources = async (dir: string, pattern: string) => {
  const found: { path: string; text: string }[] = [];
  for await (const path of new Glob(pattern).scan(`${REPO}${dir}`)) {
    if (/\.test\.tsx?$/.test(path)) continue;
    found.push({ path: `${dir}/${path}`, text: await Bun.file(`${REPO}${dir}/${path}`).text() });
  }
  return found;
};

describe('the carrier check stays off (MOD-06 rule 25, disabled path)', () => {
  test('rule 25: no API or worker code writes a carrier_checks row', async () => {
    const writers = [
      ...(await sources('apps/api/src', '**/*.ts')),
      ...(await sources('apps/worker/src', '**/*.ts')),
    ]
      .filter(({ text }) => /(INSERT\s+INTO|UPDATE)\s+carrier_checks\b/i.test(text))
      .map(({ path }) => path);
    expect(writers).toEqual([]);
  });

  test('rule 25: no member route or webhook answers for the carrier check: 404', async () => {
    const app = createApp(testAppDeps());
    for (const path of [
      '/v1/verification/carrier',
      '/v1/verification/carrier/start',
      '/webhooks/carrier',
    ]) {
      const res = await app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer not-a-token' },
        body: '{}',
      });
      expect({ path, status: res.status }).toEqual({ path, status: 404 });
    }
  });

  test('rule 25: the member app has no GD1 screen and no carrier call', async () => {
    const files = await sources('apps/mobile/src', '**/*.{ts,tsx}');
    expect(files.length).toBeGreaterThan(50);
    const hits = files
      .filter(({ text }) => /\bGD1\b|verification\/carrier|carrier_check/.test(text))
      .map(({ path }) => path);
    expect(hits).toEqual([]);
  });
});
