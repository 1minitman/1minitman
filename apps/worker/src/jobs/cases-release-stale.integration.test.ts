import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  casesReleaseStale,
  claimReleaseStep,
  createCasesReleaseStale,
  RELEASE_STEPS,
  runReleaseSteps,
  type ReleaseStep,
} from './cases-release-stale';

// `cases.release_stale` (MOD-04-API-05, TRX-206; R16, R29): the shared job and its step list.

const step = (name: string, result: number | Error): ReleaseStep => ({
  name,
  run: () => (result instanceof Error ? Promise.reject(result) : Promise.resolve(result)),
});

describe('the release steps', () => {
  const database = {} as Database;

  test('MOD-04 ships the claim release, MOD-09 the age-check expiry after it; each step runs in order', async () => {
    expect(RELEASE_STEPS.map((s) => s.name)).toEqual(['claims', 'age_checks']);
    const logger = recordingLogger();
    expect(await runReleaseSteps(database, [step('a', 2), step('b', 0)], { logger })).toEqual({
      a: 2,
      b: 0,
    });
  });

  test('a failed step is logged, the next still runs, and the run fails', async () => {
    const logger = recordingLogger();
    const ran: string[] = [];
    const later: ReleaseStep = {
      name: 'later',
      run: () => {
        ran.push('later');
        return Promise.resolve(1);
      },
    };
    // P-1328: a canary in the message; the log line carries the error's name only.
    const broken = new RangeError('boom canary.member@example.com +447700900123');
    await expect(
      runReleaseSteps(database, [step('broken', broken), later], { logger }),
    ).rejects.toBe(broken);
    await Bun.sleep(0);
    expect(ran).toEqual(['later']);
    expect(logger.lines.find((line) => line.message === 'release step failed')?.fields).toEqual({
      step: 'broken',
      error: 'RangeError',
    });
    expect(JSON.stringify(logger.lines)).not.toContain('canary.member@example.com');
    expect(JSON.stringify(logger.lines)).not.toContain('447700900123');
  });

  test('an aborted run stops before the next step', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(
      await runReleaseSteps(database, [step('a', 1)], {
        logger: recordingLogger(),
        signal: controller.signal,
      }),
    ).toEqual({});
  });

  test('the job is cases.release_stale and logs what each step released', async () => {
    expect(casesReleaseStale.name).toBe('cases.release_stale');
    const logger = recordingLogger();
    await createCasesReleaseStale([step('claims', 3)]).handle({}, { database, logger } as never);
    expect(logger.lines.find((line) => line.message === 'stale claims released')?.fields).toEqual({
      claims: 3,
    });
  });
});

describe.skipIf(!databaseTestsReady)('the claim release step on PostgreSQL', () => {
  let worker: Database;
  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(() => worker.close());

  test('reads the timeout and releases (a number, never a failure)', async () => {
    const released = await claimReleaseStep.run(worker, { logger: recordingLogger() });
    expect(typeof released).toBe('number');
  });
});
