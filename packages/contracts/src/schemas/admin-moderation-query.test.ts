import { describe, expect, test } from 'bun:test';
import { AdminModerationQueueQuerySchema } from './admin-moderation';

// P-0985 (TRX-760, GAP-MOD04-55): A13's queue filters. The face-match state and an upload range
// (UTC days, both included) on the media tabs; a range that ends before it starts is refused on
// `uploaded_to`; `face_match` on the prompts tab is refused; anything unknown is refused.
const parse = (query: Record<string, string>) => AdminModerationQueueQuerySchema.safeParse(query);
const paths = (query: Record<string, string>) => {
  const result = parse(query);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
};

describe('AdminModerationQueueQuery (A13 filters)', () => {
  test('the media tabs take a face-match state and an upload range', () => {
    const result = parse({
      tab: 'face_match',
      face_match: 'manual_review',
      uploaded_from: '2026-12-01',
      uploaded_to: '2026-12-24',
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      tab: 'face_match',
      face_match: 'manual_review',
      uploaded_from: '2026-12-01',
      uploaded_to: '2026-12-24',
    });
    expect(parse({ uploaded_from: '2026-12-24', uploaded_to: '2026-12-24' }).success).toBe(true);
  });

  test('refuses a range that ends before it starts, on uploaded_to', () => {
    expect(paths({ uploaded_from: '2026-12-24', uploaded_to: '2026-12-23' })).toEqual([
      'uploaded_to',
    ]);
  });

  test('refuses face_match on the prompts tab, but takes the range there', () => {
    expect(paths({ tab: 'prompts', face_match: 'match' })).toEqual(['face_match']);
    expect(parse({ tab: 'prompts', uploaded_from: '2026-12-01' }).success).toBe(true);
  });

  test('refuses an unknown state, a malformed date and an unknown parameter', () => {
    expect(paths({ face_match: 'maybe' })).toEqual(['face_match']);
    expect(paths({ uploaded_from: '24/12/2026' })).toEqual(['uploaded_from']);
    expect(parse({ uploaded: '2026-12-01' }).success).toBe(false);
  });
});
