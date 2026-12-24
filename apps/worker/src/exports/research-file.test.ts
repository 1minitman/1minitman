import { describe, expect, test } from 'bun:test';
import { planOf } from '../jobs/exports-admin-build';
import {
  RESEARCH_EXPORT_COLUMNS,
  RESEARCH_KIND,
  RESEARCH_MODULE,
  researchExportKey,
} from './research-file';

// MOD-18-API-06b (P-0963): the A35 research plan, without a database. The file itself is proven in
// research-file.integration.test.ts.

describe('planOf: the research plan (P-0963)', () => {
  const studyId = '0193a0b4-0000-7000-8000-000000000001';
  const claim = (values: Record<string, unknown>) =>
    ({
      id: 'e1',
      module: RESEARCH_MODULE,
      kind: RESEARCH_KIND,
      format: 'csv',
      filters: { study_id: studyId },
      ...values,
    }) as never;

  test('an A35 research claim plans the study’s file', () => {
    expect(planOf(claim({}))).toEqual({ kind: 'research', studyId });
    expect(researchExportKey('e1')).toBe('research/e1.csv');
  });

  test('another format, or a study id that is not one, is refused', () => {
    expect(() => planOf(claim({ format: 'jsonl' }))).toThrow('format');
    expect(() => planOf(claim({ filters: {} }))).toThrow('filters');
    expect(() => planOf(claim({ filters: { study_id: 'P01' } }))).toThrow('filters');
  });

  test('the columns hold no member, name, contact, free text or incentive (rule 27)', () => {
    for (const column of RESEARCH_EXPORT_COLUMNS) {
      expect(column).not.toMatch(/user|member|name|email|phone|comment|note|incentive|consent/);
    }
  });
});
