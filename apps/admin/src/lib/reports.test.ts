import { describe, expect, it } from 'vitest';
import {
  callSummary,
  mediaExpired,
  memberLabel,
  normaliseRef,
  reportEtag,
  reportQuery,
  reportSearch,
  triageBody,
  type AdminReport,
} from './reports';

const report = (over: Partial<AdminReport> = {}): AdminReport =>
  ({
    id: '0191a2b3-c4d5-7e6f-8a9b-9e0000000001',
    public_ref: 'R-1042',
    status: 'open',
    severity: 3,
    updated_at: '2026-12-21T10:00:00.123456Z',
    ...over,
  }) as AdminReport;

describe('A14 reports (P-0791)', () => {
  it('a reference as typed: case, spaces and a bare number all find it; anything else is not one', () => {
    expect(normaliseRef(' r-1042 ')).toBe('R-1042');
    expect(normaliseRef('1042')).toBe('R-1042');
    expect(normaliseRef('R-0042')).toBeUndefined();
    expect(normaliseRef('R-12a')).toBeUndefined();
    expect(normaliseRef('')).toBeUndefined();
  });

  it('the URL keeps only what the API accepts; the default sort is left out', () => {
    expect(
      reportSearch({
        public_ref: 'r-7',
        status: 'triaged',
        reason_key: 'harassment',
        context: 'chat_actions',
        severity: '5',
        country: 'NG',
        overdue: 'true',
        sort: 'severity:desc',
      }),
    ).toEqual({
      public_ref: 'R-7',
      status: 'triaged',
      reason_key: 'harassment',
      context: 'chat_actions',
      severity: 5,
      country: 'NG',
      overdue: true,
      sort: 'severity:desc',
    });
    expect(
      reportSearch({
        status: 'closed',
        reason_key: 'Bad Key',
        severity: '9',
        country: 'ng',
        sort: 'created_at:desc',
        overdue: 'maybe',
      }),
    ).toEqual({});
    expect(reportQuery({ overdue: false, severity: 4 }, 'c1')).toEqual({
      overdue: 'false',
      severity: 4,
      cursor: 'c1',
    });
  });

  it('a triage sends only what changed, with the reason; nothing when nothing did', () => {
    const r = report();
    expect(triageBody(r, { severity: 3, status: '', priority: '' }, 'x')).toBeNull();
    expect(triageBody(r, { severity: 5, status: 'in_review', priority: '' }, ' Threats ')).toEqual({
      severity: 5,
      status: 'in_review',
      reason: 'Threats',
    });
    expect(triageBody(r, { severity: 3, status: '', priority: 4 }, 'Raise it')).toEqual({
      priority: 4,
      reason: 'Raise it',
    });
  });

  it('If-Match is the report’s updated_at as the API gave it, quoted', () => {
    expect(reportEtag(report())).toBe('"2026-12-21T10:00:00.123456Z"');
  });

  it('a member: the nickname, "erased", or unknown', () => {
    const base = { user_id: null, nickname: 'Ada', country: 'NG', erased: false };
    expect(memberLabel(base, 'Erased member', 'Unknown')).toBe('Ada');
    expect(memberLabel({ ...base, erased: true }, 'Erased member', 'Unknown')).toBe(
      'Erased member',
    );
    expect(memberLabel({ ...base, nickname: null }, 'Erased member', 'Unknown')).toBe('Unknown');
    expect(memberLabel(null, 'Erased member', 'Unknown')).toBe('Unknown');
  });

  it('call metadata: the duration only when the call was answered and ended', () => {
    const call = {
      started_at: '2026-12-21T10:00:00Z',
      duration_seconds: 0,
      answered: false,
      ended: false,
    };
    expect(callSummary(call)).toEqual({ kind: 'unanswered', seconds: 0 });
    expect(callSummary({ ...call, answered: true })).toEqual({ kind: 'no_end', seconds: 0 });
    expect(callSummary({ ...call, answered: true, ended: true, duration_seconds: 95 })).toEqual({
      kind: 'duration',
      seconds: 95,
    });
  });

  it('a signed link past its expiry, or none, means opening the evidence again', () => {
    const now = Date.parse('2026-12-21T10:00:00Z');
    const media = {
      media_id: '0191a2b3-c4d5-7e6f-8a9b-9f0000000001',
      url: 'https://media.example.test/x',
      url_expires_at: '2026-12-21T10:05:00Z',
      frozen: false,
    };
    expect(mediaExpired(media, now)).toBe(false);
    expect(mediaExpired(media, now + 5 * 60_000)).toBe(true);
    expect(mediaExpired({ ...media, url: null }, now)).toBe(true);
  });
});
