import { describe, expect, test } from 'bun:test';
import type { Database } from '@1minitman/db';
import { recordingLogger } from '../platform/test-support';
import { createI18nPublishCheck, snapshotDirectory, snapshotDirFromProcess } from './i18n-publish';

describe('snapshotDirectory', () => {
  test('an absolute directory is used', () => {
    expect(snapshotDirectory(' /srv/i18n-snapshots ')).toEqual({ dir: '/srv/i18n-snapshots' });
  });

  test('unset or blank is not_set; a relative path (the .env.example value) is not_absolute', () => {
    expect(snapshotDirectory(undefined)).toEqual({ skipped: 'not_set' });
    expect(snapshotDirectory('  ')).toEqual({ skipped: 'not_set' });
    expect(snapshotDirectory('.data/i18n-snapshots')).toEqual({ skipped: 'not_absolute' });
  });
});

test('snapshotDirFromProcess reads I18N_SNAPSHOT_DIR when called', () => {
  const before = process.env.I18N_SNAPSHOT_DIR;
  try {
    process.env.I18N_SNAPSHOT_DIR = '/srv/snapshots';
    expect(snapshotDirFromProcess()).toBe('/srv/snapshots');
    delete process.env.I18N_SNAPSHOT_DIR;
    expect(snapshotDirFromProcess()).toBeUndefined();
  } finally {
    if (before === undefined) delete process.env.I18N_SNAPSHOT_DIR;
    else process.env.I18N_SNAPSHOT_DIR = before;
  }
});

describe('i18n.publish without a usable directory', () => {
  // No query may run: the database is a stub that fails on any use.
  const database = new Proxy({} as Database, {
    get: () => {
      throw new Error('the database must not be used');
    },
  });

  for (const [value, reason] of [
    [undefined, 'not_set'],
    ['.data/i18n-snapshots', 'not_absolute'],
  ] as const) {
    test(`${String(value)}: one warning naming the setting, and the run ends ok`, async () => {
      const logger = recordingLogger();
      const job = createI18nPublishCheck({ snapshotDir: () => value });
      expect(job.name).toBe('i18n.publish');
      await job.handle({}, { database, logger });
      expect(logger.lines).toEqual([
        {
          level: 'warn',
          message: 'i18n snapshot check skipped',
          fields: { missing: ['I18N_SNAPSHOT_DIR'], reason },
        },
      ]);
    });
  }
});
