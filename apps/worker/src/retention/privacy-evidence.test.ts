import { expect, test } from 'bun:test';
import { recordingLogger } from '../platform/test-support';
import {
  parsePrivacyEvidenceRetentionDays,
  privacyEvidenceRetentionPart,
} from './privacy-evidence';

// The privacy-evidence part's settings and its storage guard (P-0759; TRX-536), with no database.

test('the retention days: the seeded 90 when missing or not a number, clamped to 1..3650', () => {
  expect(
    [null, undefined, '30', Number.NaN, 30, 0, -5, 4000, 12.7].map(
      parsePrivacyEvidenceRetentionDays,
    ),
  ).toEqual([90, 90, 90, 90, 30, 1, 1, 3650, 12]);
});

test('without storage settings the part is skipped in local and fails elsewhere, before the database', async () => {
  const storage = () => ({ ok: false as const, missing: ['R2_ACCESS_KEY_ID'] });
  const context = { database: {} as never, logger: recordingLogger() };
  expect(await privacyEvidenceRetentionPart({ storage, appEnv: 'local' }).run(context)).toEqual({
    skipped: 1,
  });
  expect(context.logger.lines.map((line) => line.level)).toEqual(['warn']);
  await expect(
    privacyEvidenceRetentionPart({ storage, appEnv: 'staging' }).run(context),
  ).rejects.toThrow('set R2_ACCESS_KEY_ID');
});
