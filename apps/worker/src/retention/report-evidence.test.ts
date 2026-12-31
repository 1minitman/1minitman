import { describe, expect, test } from 'bun:test';
import type { Database } from '@1minitman/db';
import { createRetentionPurge } from '../jobs/retention-purge';
import { recordingLogger } from '../platform/test-support';
import {
  parseReportEvidenceMonths,
  readReportEvidenceMonths,
  REPORT_EVIDENCE_MONTHS_KEY,
  reportEvidenceRetentionPart,
} from './report-evidence';

// The report-evidence part's reading of `retention.report_evidence_months` (P-0652, TRX-433;
// migration 0204: 1..12). The purge itself is proven on PostgreSQL in
// report-evidence.integration.test.ts.

/** A database whose only query, the key's read, answers `rows`. */
const configRows = (rows: { value: unknown }[]) =>
  ({ sql: () => Promise.resolve(rows) }) as unknown as Database;

describe('retention.report_evidence_months', () => {
  test('a whole number from 1 to 12 is the retention', () => {
    expect(parseReportEvidenceMonths(1)).toBe(1);
    expect(parseReportEvidenceMonths(12)).toBe(12);
  });

  test('anything else fails the part instead of guessing: 0, 13, a fraction, text, not set', () => {
    for (const value of [0, 13, -1, 6.5, '12', null, undefined, {}]) {
      expect(() => parseReportEvidenceMonths(value)).toThrow(
        `${REPORT_EVIDENCE_MONTHS_KEY} must be a whole number of months from 1 to 12`,
      );
    }
  });

  test('a missing key fails the part', async () => {
    await expect(readReportEvidenceMonths(configRows([]))).rejects.toThrow(
      `${REPORT_EVIDENCE_MONTHS_KEY} is missing`,
    );
    expect(await readReportEvidenceMonths(configRows([{ value: 12 }]))).toBe(12);
  });

  test('the part is MOD-09\'s "report-evidence", and a key out of range fails it before any delete', async () => {
    const part = reportEvidenceRetentionPart();
    expect([part.name, part.owner]).toEqual(['report-evidence', 'MOD-09']);
    await expect(
      part.run({ database: configRows([{ value: 13 }]), logger: recordingLogger() }),
    ).rejects.toThrow(REPORT_EVIDENCE_MONTHS_KEY);
  });

  // P-1320 (GAP-MOD16-46): the run's error log holds the error's label, never its message; the
  // part's own error still names the key.
  test("a failed read names the key in the part's error; the run's error log holds the label, never the value", async () => {
    for (const rows of [[], [{ value: null }], [{ value: 987 }]]) {
      const logger = recordingLogger();
      await expect(
        createRetentionPurge([reportEvidenceRetentionPart()]).handle(
          {},
          { database: configRows(rows), logger },
        ),
      ).rejects.toThrow('retention.purge: parts failed: report-evidence (Error)');
      expect(logger.lines).toHaveLength(1);
      const [line] = logger.lines;
      expect(line).toMatchObject({ level: 'error', fields: { part: 'report-evidence' } });
      expect(line?.fields?.error).toBe('Error');
      expect(JSON.stringify(logger.lines)).not.toContain('987');
    }
  });
});
