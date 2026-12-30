import { describe, expect, test } from 'bun:test';
import type { Database } from '@1minitman/db';
import type { JobContext } from '../platform/job';
import { messagesPurge, purgeMessages } from './messages-purge';

// `messages.purge` (MOD-08-WRK-04, P-0457): the loop over purge_messages() (proven on PostgreSQL in
// packages/db/src/change-set-0093.test.ts) and what the job logs: counts only.

type Row = {
  o_deleted: number;
  o_erased: number;
  o_held: number;
  o_client_ids: number;
  o_failures: number;
  o_off: number;
  o_media_checked: number;
};
const row = (over: Partial<Row> = {}): Row => ({
  o_deleted: 0,
  o_erased: 0,
  o_held: 0,
  o_client_ids: 0,
  o_failures: 0,
  o_off: 0,
  o_media_checked: 0,
  ...over,
});

/** A database whose purge_messages() answers the given rows in turn, recording each batch size. */
const fake = (rows: Row[]) => {
  const batches: unknown[] = [];
  const sql = (_strings: TemplateStringsArray, ...values: unknown[]) => {
    batches.push(values[0]);
    return Promise.resolve([rows.shift() ?? row()]);
  };
  return { database: { sql } as unknown as Database, batches };
};

describe('the message purge loop', () => {
  test('calls again while any pass came back full; adds the passes up; held is the most seen', async () => {
    const { database, batches } = fake([
      row({ o_deleted: 2, o_held: 1 }),
      row({ o_erased: 2, o_client_ids: 1, o_held: 3 }),
      row({ o_media_checked: 2, o_held: 1 }),
      row({ o_deleted: 1, o_failures: 1, o_off: 2, o_media_checked: 1 }),
    ]);
    const outcome = await purgeMessages(database, { batchSize: 2 });
    expect(outcome).toEqual({
      deleted: 3,
      erased: 2,
      held: 3,
      clientIds: 1,
      failures: 1,
      off: 2,
      mediaChecked: 3,
      batches: 4,
    });
    expect(batches).toEqual([2, 2, 2, 2]);
  });

  test('a full media check alone calls again (0340); every pass short stops', async () => {
    const { database, batches } = fake([
      row({ o_media_checked: 3 }),
      row({ o_media_checked: 2 }),
      row({ o_media_checked: 3 }),
    ]);
    const outcome = await purgeMessages(database, { batchSize: 3 });
    expect([outcome.batches, outcome.mediaChecked, batches.length]).toEqual([2, 5, 2]);
  });

  test('stops at the run cap, and when the run is aborted', async () => {
    const full = () => row({ o_client_ids: 5 });
    const capped = fake([full(), full(), full(), full()]);
    expect((await purgeMessages(capped.database, { batchSize: 5, maxBatches: 2 })).batches).toBe(2);
    const stopped = new AbortController();
    stopped.abort();
    expect((await purgeMessages(fake([full()]).database, { signal: stopped.signal })).batches).toBe(
      0,
    );
  });

  test('the job logs counts only, and says when retention is not configured', async () => {
    const lines: [string, unknown][] = [];
    const logger = {
      info: (message: string, fields?: unknown) => lines.push([message, fields]),
      debug: () => {},
      warn: () => {},
      error: () => {},
      child: () => logger,
    };
    const { database } = fake([row({ o_deleted: 1, o_off: 2 })]);
    await messagesPurge.handle({}, { database, logger } as unknown as JobContext);
    expect(lines).toEqual([
      ['messages purge: retention not configured for some passes', { off: 2 }],
      [
        'messages purged',
        {
          deleted: 1,
          erased: 0,
          held: 0,
          client_ids: 0,
          failures: 0,
          media_checked: 0,
          batches: 1,
        },
      ],
    ]);
    const quiet: [string, unknown][] = [];
    await messagesPurge.handle({}, {
      database: fake([row()]).database,
      logger: { ...logger, info: (m: string, f?: unknown) => quiet.push([m, f]) },
      signal: new AbortController().signal,
    } as unknown as JobContext);
    expect(quiet.map(([m]) => m)).toEqual(['messages purged']);
  });

  test('the job resolves with its rows by registry rule; the joint client id count is left out (P-1336)', async () => {
    const logger = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} };
    const { database } = fake([row({ o_deleted: 2, o_erased: 1, o_client_ids: 4 })]);
    const output = await messagesPurge.handle({}, { database, logger } as unknown as JobContext);
    expect(output).toEqual({ rows_affected: { messages: 3 } });
  });
});
