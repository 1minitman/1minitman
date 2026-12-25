import { describe, expect, it } from 'vitest';
import {
  BULK_MAX,
  approveBlock,
  bulkAllowed,
  claimState,
  decideBody,
  isMediaFiltered,
  isSensitive,
  labelTexts,
  mediaSearch,
  percent,
  queueQuery,
  reasonOk,
  refreshIn,
  tabOf,
} from './media-moderation';

const photo = {
  media_kind: 'photo' as const,
  status: 'processing' as const,
  face_match: 'match' as const,
  colour_filter_detected: false,
};

describe('the URL', () => {
  it('keeps only what the API accepts, and leaves the default tab out', () => {
    expect(mediaSearch({})).toEqual({});
    expect(mediaSearch({ tab: 'media' })).toEqual({});
    expect(mediaSearch({ tab: 'prompts', kind: 'clip', label: 'nudity', country: 'GH' })).toEqual({
      tab: 'prompts',
      kind: 'clip',
      label: 'nudity',
      country: 'GH',
    });
    expect(
      mediaSearch({ tab: 'everything', kind: 'gif', label: 'Bad Label!', country: 'gh' }),
    ).toEqual({});
    expect(mediaSearch({ label: 'x'.repeat(61) })).toEqual({});
  });

  it('asks the API for the tab, always, with the filters and the cursor', () => {
    expect(tabOf({})).toBe('media');
    expect(queueQuery({})).toEqual({ tab: 'media' });
    expect(queueQuery({ tab: 'face_match', country: 'NG' }, 'c1')).toEqual({
      tab: 'face_match',
      country: 'NG',
      cursor: 'c1',
    });
    expect(isMediaFiltered({ tab: 'prompts' })).toBe(false);
    expect(isMediaFiltered({ label: 'qr' })).toBe(true);
  });
});

describe('the face-match and upload filters (P-0985, GAP-MOD04-55)', () => {
  it('keeps a known state and real days; drops what the API would refuse', () => {
    expect(
      mediaSearch({
        face_match: 'manual_review',
        uploaded_from: '2026-12-01',
        uploaded_to: '2026-12-24',
      }),
    ).toEqual({
      face_match: 'manual_review',
      uploaded_from: '2026-12-01',
      uploaded_to: '2026-12-24',
    });
    // A prompt has no face; a range may not end before it starts; days must exist.
    expect(mediaSearch({ tab: 'prompts', face_match: 'match' })).toEqual({ tab: 'prompts' });
    expect(mediaSearch({ uploaded_from: '2026-12-24', uploaded_to: '2026-12-01' })).toEqual({
      uploaded_from: '2026-12-24',
    });
    expect(
      mediaSearch({ face_match: 'maybe', uploaded_from: '2026-02-30', uploaded_to: '24/12/2026' }),
    ).toEqual({});
  });

  it('drops an impossible month or day without throwing (a hand-edited URL)', () => {
    for (const day of ['2026-13-45', '2026-00-10', '2026-12-32', '0000-00-00']) {
      expect(mediaSearch({ uploaded_from: day })).toEqual({});
      expect(mediaSearch({ uploaded_to: day })).toEqual({});
    }
    expect(mediaSearch({ uploaded_from: '2026-13-45', uploaded_to: '2026-12-01' })).toEqual({
      uploaded_to: '2026-12-01',
    });
  });

  it('sends them, never a face-match state on the prompts tab', () => {
    expect(
      queueQuery({
        face_match: 'no_match',
        uploaded_from: '2026-12-01',
        uploaded_to: '2026-12-02',
      }),
    ).toEqual({
      tab: 'media',
      face_match: 'no_match',
      uploaded_from: '2026-12-01',
      uploaded_to: '2026-12-02',
    });
    expect(
      queueQuery({ tab: 'prompts', face_match: 'match', uploaded_from: '2026-12-01' }),
    ).toEqual({
      tab: 'prompts',
      uploaded_from: '2026-12-01',
    });
    expect(isMediaFiltered({ face_match: 'pending' })).toBe(true);
    expect(isMediaFiltered({ uploaded_to: '2026-12-01' })).toBe(true);
  });
});

describe('what a card says', () => {
  it('blurs nudity and violence, and their sub-labels, only', () => {
    expect(isSensitive({ nudity: 0.9 })).toBe(true);
    expect(isSensitive({ 'violence.graphic': 0.4 })).toBe(true);
    expect(isSensitive({ Nudity: true })).toBe(true);
    expect(isSensitive({ text: 0.8, qr: true, nudityish: 1 })).toBe(false);
    expect(isSensitive({})).toBe(false);
  });

  it('puts labels and scores in words, sorted', () => {
    expect(percent(0.923)).toBe('92%');
    expect(percent(0)).toBe('0%');
    expect(percent(1)).toBe('100%');
    expect(percent(1.2)).toBeNull();
    expect(percent(-0.1)).toBeNull();
    expect(percent('0.5')).toBeNull();
    expect(percent(null)).toBeNull();
    expect(labelTexts({ violence: 0.31, transcription: 'unavailable', qr: true })).toEqual([
      'qr',
      'transcription: unavailable',
      'violence 31%',
    ]);
  });
});

describe('bulk decisions (rule 20)', () => {
  it('never take voice, and take at most 50', () => {
    expect(BULK_MAX).toBe(50);
    for (const kind of ['photo', 'clip', 'chat_image', 'group_avatar', 'evidence'] as const) {
      expect(bulkAllowed({ media_kind: kind })).toBe(true);
    }
    for (const kind of ['voice_prompt', 'voice_intro', 'chat_voice'] as const) {
      expect(bulkAllowed({ media_kind: kind })).toBe(false);
    }
  });
});

describe('approve (rule 16)', () => {
  it('says why the database would refuse a live asset', () => {
    expect(approveBlock(photo)).toBeNull();
    expect(approveBlock({ ...photo, face_match: 'not_required' })).toBeNull();
    expect(approveBlock({ ...photo, face_match: 'no_match' })).toBe('face');
    expect(approveBlock({ ...photo, face_match: 'pending' })).toBe('processing');
    expect(approveBlock({ ...photo, colour_filter_detected: true })).toBe('colour');
    expect(approveBlock({ ...photo, status: 'deleted' })).toBe('deleted');
    // A clip carries the face check but not the colour one.
    expect(approveBlock({ ...photo, media_kind: 'clip', colour_filter_detected: true })).toBeNull();
    expect(approveBlock({ ...photo, media_kind: 'clip', face_match: 'no_match' })).toBe('face');
    // Voice and chat media carry neither.
    expect(
      approveBlock({ ...photo, media_kind: 'voice_prompt', face_match: 'no_match' }),
    ).toBeNull();
  });

  it('on a manual face review, follows the reviewer’s own face decision', () => {
    const review = { ...photo, face_match: 'manual_review' as const };
    expect(approveBlock(review, 'match')).toBeNull();
    expect(approveBlock(review, 'no_match')).toBe('face');
    expect(approveBlock({ ...review, colour_filter_detected: true }, 'match')).toBe('colour');
  });
});

describe('the decide body', () => {
  const reason = '  matches the rules  ';

  it('sends a face decision only with an approve on a manual review', () => {
    const review = { face_match: 'manual_review' as const };
    expect(decideBody(review, { decision: 'approve', faceMatch: 'match', reason })).toEqual({
      decision: 'approve',
      face_match: 'match',
      reason: 'matches the rules',
    });
    expect(
      decideBody({ face_match: 'match' }, { decision: 'approve', faceMatch: 'match', reason }),
    ).toEqual({ decision: 'approve', reason: 'matches the rules' });
    expect(decideBody(review, { decision: 'hide', faceMatch: 'no_match', reason })).toEqual({
      decision: 'hide',
      reason: 'matches the rules',
    });
  });

  it('sends a reason code only to reject', () => {
    expect(
      decideBody({ face_match: 'match' }, { decision: 'reject', reasonCode: 'nudity', reason }),
    ).toEqual({ decision: 'reject', reason_code: 'nudity', reason: 'matches the rules' });
    expect(
      decideBody({ face_match: 'match' }, { decision: 'escalate', reasonCode: 'nudity', reason }),
    ).toEqual({ decision: 'escalate', reason: 'matches the rules' });
  });

  it('bounds the admin reason at 5 to 2000 characters after trimming', () => {
    expect(reasonOk('abcd')).toBe(false);
    expect(reasonOk('  abcde  ')).toBe(true);
    expect(reasonOk('x'.repeat(2000))).toBe(true);
    expect(reasonOk('x'.repeat(2001))).toBe(false);
  });
});

describe('claims', () => {
  const open = (status: string, claimed_by: string | null) => ({ status, claimed_by });

  it('is mine only when I hold every open case', () => {
    expect(claimState([], 'me')).toBe('none');
    expect(claimState([open('decided', null)], 'me')).toBe('none');
    expect(claimState([open('queued', null)], 'me')).toBe('unclaimed');
    expect(claimState([open('claimed', 'me'), open('queued', null)], 'me')).toBe('unclaimed');
    expect(claimState([open('claimed', 'me'), open('claimed', 'me')], 'me')).toBe('mine');
    expect(claimState([open('claimed', 'me'), open('claimed', 'you')], 'me')).toBe('other');
    expect(claimState([open('claimed', 'you')], undefined)).toBe('other');
  });
});

describe('links', () => {
  it('are read again 10 seconds before they run out, never sooner than a second', () => {
    const now = Date.parse('2026-12-24T10:00:00Z');
    expect(refreshIn('2026-12-24T10:05:00Z', now)).toBe(290_000);
    expect(refreshIn('2026-12-24T10:00:05Z', now)).toBe(1_000);
    expect(refreshIn(null, now)).toBe(false);
    expect(refreshIn('soon', now)).toBe(false);
  });
});
