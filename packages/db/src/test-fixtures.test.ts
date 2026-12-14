import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady, withRemoteConfigForTest } from './test-env';

// The config helper tests use (P-0480): a value set as the owner is what every login reads while
// the test runs, the old value is back afterwards even when the test fails, a missing key is
// refused, and two tests changing one key take turns. It changes `discovery.pass_memory_days`
// and `intro.seconds` and always puts them back.
const urls = {
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const worker = postgres(urls.worker ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await worker.end();
});

const valueOf = async (key: string) =>
  (await worker<{ value: unknown }[]>`SELECT value FROM remote_config WHERE key = ${key}`)[0]
    ?.value;
/** The jsonb type of a key's value: 'null' for a key that is not set. */
const typeOf = async (key: string) =>
  (
    await worker<{ type: string }[]>`
      SELECT jsonb_typeof(value) AS type FROM remote_config WHERE key = ${key}`
  )[0]?.type;

describe.skipIf(!ready)('withRemoteConfigForTest', () => {
  test('every login reads the value while the test runs; the old one is back afterwards', async () => {
    const before = await valueOf('discovery.pass_memory_days');
    const seen = await withRemoteConfigForTest({ 'discovery.pass_memory_days': 7 }, () =>
      valueOf('discovery.pass_memory_days'),
    );
    expect(seen).toBe(7);
    expect(await valueOf('discovery.pass_memory_days')).toEqual(before);
  });

  test('the old value is back when the test throws', async () => {
    const before = await valueOf('intro.seconds');
    const failure = new Error('the test failed');
    await expect(
      withRemoteConfigForTest({ 'intro.seconds': 45 }, async () => {
        expect(await valueOf('intro.seconds')).toBe(45);
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await valueOf('intro.seconds')).toEqual(before);
  });

  test('a key that is not set (JSON null) is not set again afterwards', async () => {
    expect(await typeOf('badge.qa_sample_percent')).toBe('null');
    const seen = await withRemoteConfigForTest({ 'badge.qa_sample_percent': 7 }, () =>
      valueOf('badge.qa_sample_percent'),
    );
    expect({ seen, after: await typeOf('badge.qa_sample_percent') }).toEqual({
      seen: 7,
      after: 'null',
    });
  });

  test('a key set to null holds JSON null while the test runs, and its value comes back', async () => {
    const before = await valueOf('intro.seconds');
    const seen = await withRemoteConfigForTest({ 'intro.seconds': null }, () =>
      typeOf('intro.seconds'),
    );
    expect({ seen, after: await valueOf('intro.seconds') }).toEqual({
      seen: 'null',
      after: before,
    });
  });

  test('a key that does not exist is refused and nothing changes', async () => {
    const before = await valueOf('intro.seconds');
    let ran = false;
    await expect(
      withRemoteConfigForTest({ 'intro.seconds': 45, 'test.p0480_missing': 1 }, async () => {
        ran = true;
      }),
    ).rejects.toThrow('remote_config has no key test.p0480_missing');
    expect({ ran, value: await valueOf('intro.seconds') }).toEqual({ ran: false, value: before });
  });

  test('two tests changing one key take turns', async () => {
    const before = await valueOf('intro.seconds');
    const seen: string[] = [];
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let started: () => void = () => {};
    const firstIn = new Promise<void>((resolve) => (started = resolve));
    const first = withRemoteConfigForTest({ 'intro.seconds': 30 }, async () => {
      started();
      await held;
      seen.push(`first ${String(await valueOf('intro.seconds'))}`);
    });
    await firstIn;
    const second = withRemoteConfigForTest({ 'intro.seconds': 40 }, async () => {
      seen.push(`second ${String(await valueOf('intro.seconds'))}`);
    });
    await Bun.sleep(150);
    release();
    await Promise.all([first, second]);
    expect(seen).toEqual(['first 30', 'second 40']);
    expect(await valueOf('intro.seconds')).toEqual(before);
  });
});
