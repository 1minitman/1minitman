import { ADMIN_ID, problem, type FakeConsole } from './console-api';
import { CASE_REASONS, REPORT_CASE } from './safety-cases';

// A14's reports (P-0791) on the fake API: a few made-up reports; the list's filters and default
// order (newest first); one by id with its `updated_at` as the ETag; triage (If-Match), resolve
// (a resolved report 409 `illegal_state`), duplicate; and the frozen evidence, opened with a
// reason (503 when told to), with a watermark and a 10-minute idle close. Concrete paths per
// report, so the shared fake stays as it is.

export const OPEN_REPORT = '0191a2b3-c4d5-7e6f-8a9b-9e0000000001';
export const TRIAGED_REPORT = '0191a2b3-c4d5-7e6f-8a9b-9e0000000002';
export const RESOLVED_REPORT = '0191a2b3-c4d5-7e6f-8a9b-9e0000000003';
export const GONE_REPORT = '0191a2b3-c4d5-7e6f-8a9b-9e0000000099';
export const REPORTED = '0191a2b3-c4d5-7e6f-8a9b-9d00000abcd1';

const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
let tick = 0;
const stamp = () => {
  tick += 1;
  return `2026-12-21T10:00:${String(tick % 60).padStart(2, '0')}.${String(100000 + tick)}Z`;
};

type Report = Record<string, unknown> & {
  id: string;
  public_ref: string;
  status: string;
  severity: number;
  updated_at: string;
  created_at: string;
};

const make = (over: Partial<Report> & Pick<Report, 'id' | 'public_ref'>): Report => ({
  subject_type: 'user',
  subject_id: REPORTED,
  reporter: { user_id: null, nickname: 'Bola', country: 'NG', erased: false },
  reported: { user_id: REPORTED, nickname: 'Ada', country: 'NG', erased: false },
  context: 'chat_actions',
  reason_key: 'harassment',
  human_within_1h: false,
  details: 'Kept sending messages after I said stop.',
  include_messages: true,
  also_blocked: true,
  status: 'open',
  severity: 3,
  sla_due_at: at(240),
  overdue: false,
  case_id: REPORT_CASE,
  duplicate_of: null,
  resolution_code: null,
  resolved_at: null,
  reporter_notified_at: null,
  evidence_count: 4,
  created_at: at(-60),
  updated_at: stamp(),
  ...over,
});

// P-1079 (TRX-855): made when it is answered, so its media link is never already past its expiry
// when a worker loaded this file minutes before the test runs.
export const evidence = () => ({
  report_id: OPEN_REPORT,
  public_ref: 'R-1042',
  include_messages: true,
  items: [
    {
      id: '0191a2b3-c4d5-7e6f-8a9b-9a1000000001',
      kind: 'message_snapshot',
      messages: [
        {
          sender: 'reported_member',
          kind: 'text',
          text: 'Answer me now',
          sent_at: '2026-12-21T09:00:00.000000Z',
          safety_flags: ['pressure'],
        },
        {
          sender: 'reporter',
          kind: 'text',
          text: 'Please stop',
          sent_at: '2026-12-21T09:01:00.000000Z',
          safety_flags: [],
        },
      ],
      media: null,
      call: null,
      profile: null,
      created_at: '2026-12-21T09:02:00.000000Z',
    },
    {
      id: '0191a2b3-c4d5-7e6f-8a9b-9a1000000002',
      kind: 'screenshot',
      messages: null,
      media: {
        media_id: '0191a2b3-c4d5-7e6f-8a9b-9a2000000001',
        url: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
        url_expires_at: at(5),
        frozen: true,
      },
      call: null,
      profile: null,
      created_at: '2026-12-21T09:02:00.000000Z',
    },
    {
      id: '0191a2b3-c4d5-7e6f-8a9b-9a1000000003',
      kind: 'call_metadata',
      messages: null,
      media: null,
      call: {
        started_at: '2026-12-21T08:00:00.000000Z',
        duration_seconds: 0,
        answered: false,
        ended: false,
      },
      profile: null,
      created_at: '2026-12-21T09:02:00.000000Z',
    },
    {
      id: '0191a2b3-c4d5-7e6f-8a9b-9a1000000004',
      kind: 'profile_snapshot',
      messages: null,
      media: null,
      call: null,
      profile: { nickname: 'Ada', bio: 'Hello' },
      created_at: '2026-12-21T09:02:00.000000Z',
    },
  ],
  watermark: { display_name: 'Ada Admin', opened_at: '2026-12-21T10:00:00.000000Z' },
  idle_close_minutes: 10,
});

export const answerSafetyReports = (console: FakeConsole) => {
  const reports: Report[] = [
    make({ id: OPEN_REPORT, public_ref: 'R-1042', severity: 3 }),
    make({
      id: TRIAGED_REPORT,
      public_ref: 'R-1043',
      status: 'triaged',
      severity: 5,
      reason_key: 'threats',
      overdue: true,
      sla_due_at: at(-30),
      created_at: at(-120),
      reported: { user_id: null, nickname: 'Gone', country: null, erased: true },
    }),
    make({
      id: RESOLVED_REPORT,
      public_ref: 'R-1044',
      status: 'dismissed',
      severity: 1,
      resolution_code: 'harassment',
      resolved_at: at(-10),
      created_at: at(-200),
    }),
  ];
  const state = { evidenceDown: false };
  const find = (path: string) => reports.find((item) => path.includes(item.id));

  console.answer('GET /admin/v1/reports', (_body, _state, _path, query) => {
    let items = [...reports];
    const ref = query.get('public_ref');
    if (ref) items = items.filter((item) => item.public_ref === ref);
    for (const key of ['status', 'context', 'reason_key'] as const) {
      const value = query.get(key);
      if (value) items = items.filter((item) => item[key] === value);
    }
    const severity = query.get('severity');
    if (severity) items = items.filter((item) => item.severity === Number(severity));
    const overdue = query.get('overdue');
    if (overdue) items = items.filter((item) => String(item.overdue) === overdue);
    const sort = query.get('sort');
    items.sort((a, b) =>
      sort === 'severity:desc'
        ? b.severity - a.severity
        : sort === 'sla_due_at:asc'
          ? String(a.sla_due_at).localeCompare(String(b.sla_due_at))
          : b.created_at.localeCompare(a.created_at),
    );
    // P-1042 (TRX-818): as the API, a list row carries no reporter and no `details`.
    const rows = items.map(({ reporter: _reporter, details: _details, ...row }) => row);
    return {
      status: 200,
      json: { items: rows, next_cursor: null, prev_cursor: null, has_more: false },
    };
  });
  console.answer('GET /admin/v1/cases/reasons', () => ({
    status: 200,
    json: { items: CASE_REASONS },
  }));

  for (const id of [...reports.map((item) => item.id), GONE_REPORT]) {
    console.answer(`GET /admin/v1/reports/${id}`, (_body, _state, path) => {
      const item = find(path);
      return item
        ? { status: 200, json: item, headers: { etag: `"${item.updated_at}"` } }
        : problem(404, 'not_found');
    });
    console.answer(`PATCH /admin/v1/reports/${id}`, (body, fake, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      if (['actioned', 'dismissed', 'duplicate'].includes(item.status)) {
        return problem(409, 'illegal_state');
      }
      if (fake.calls.at(-1)?.ifMatch !== `"${item.updated_at}"`) {
        return problem(412, 'precondition_failed');
      }
      const { reason: _reason, priority: _priority, ...fields } = body as Record<string, unknown>;
      Object.assign(item, fields, { updated_at: stamp() });
      return { status: 200, json: item, headers: { etag: `"${item.updated_at}"` } };
    });
    console.answer(`POST /admin/v1/reports/${id}/resolve`, (body, _fake, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      if (['actioned', 'dismissed', 'duplicate'].includes(item.status)) {
        return problem(409, 'illegal_state');
      }
      const sent = body as { resolution: string; resolution_code: string };
      Object.assign(item, {
        status: sent.resolution,
        resolution_code: sent.resolution_code,
        resolved_at: new Date().toISOString(),
        updated_at: stamp(),
      });
      return { status: 200, json: item };
    });
    console.answer(`POST /admin/v1/reports/${id}/duplicate`, (body, _fake, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      const primary = reports.find(
        (other) => other.id === (body as { primary_report_id: string }).primary_report_id,
      );
      if (!primary || primary.id === item.id || primary.status === 'duplicate') {
        return problem(409, 'illegal_state');
      }
      Object.assign(item, { status: 'duplicate', duplicate_of: primary.id, updated_at: stamp() });
      return { status: 200, json: item };
    });
    console.answer(`POST /admin/v1/reports/${id}/evidence`, (_body, _fake, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      if (state.evidenceDown) return problem(503, 'dependency_unavailable');
      return {
        status: 200,
        json: { ...evidence(), report_id: item.id, public_ref: item.public_ref },
      };
    });
  }
  /** Another admin triages a report behind the page's back, for the 412 case. */
  const changeElsewhere = (reportId: string) => {
    const item = reports.find((report) => report.id === reportId);
    if (item) {
      item.severity = 4;
      item.updated_at = stamp();
    }
  };
  return { reports, state, changeElsewhere, me: ADMIN_ID };
};
