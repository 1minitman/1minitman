import { describe, expect, test } from 'bun:test';
import { grantJobReads, JOB_READ_GRANT, type QueueSql } from './queue-grants';
import { recordingLogger } from './test-support';

const queue = (run: (text: string) => Promise<unknown>) => {
  const calls: string[] = [];
  const sql: QueueSql = {
    executeSql: (text) => {
      calls.push(text);
      return run(text);
    },
  };
  return { sql, calls };
};

describe('grantJobReads', () => {
  test('runs the db:roles grant once on the queue connection and reports success', async () => {
    const logger = recordingLogger();
    const { sql, calls } = queue(() => Promise.resolve({ rows: [] }));
    expect(await grantJobReads(sql, logger)).toBe(true);
    expect(calls).toEqual([JOB_READ_GRANT]);
    expect(logger.lines).toEqual([]);
  });

  test('grants nothing beyond db:roles: schema usage and SELECT on pgboss.job, to app_admin_api', () => {
    const grants = JOB_READ_GRANT.match(/GRANT [^;]+;/g);
    expect(grants).toEqual([
      'GRANT USAGE ON SCHEMA pgboss TO app_admin_api;',
      'GRANT SELECT ON pgboss.job TO app_admin_api;',
    ]);
  });

  test('a failure is a warning with the error code and table only, never a crash', async () => {
    const logger = recordingLogger();
    const error = Object.assign(new Error('permission denied for table job; secret=hunter2'), {
      code: '42501',
    });
    const { sql } = queue(() => Promise.reject(error));
    expect(await grantJobReads(sql, logger)).toBe(false);
    expect(logger.lines).toEqual([
      {
        level: 'warn',
        message: 'queue grant failed',
        fields: { table: 'pgboss.job', error: '42501' },
      },
    ]);
  });
});
