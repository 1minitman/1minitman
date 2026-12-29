import { ADMIN_ID, problem, type FakeConsole } from './console-api';

// A14's case queue (P-0788) on the fake API: a few made-up cases; the list's filters and its
// default order (priority desc, then SLA asc; rule 13); claim, claim-next and release with the
// API's refusals (another admin's live claim 409 `already_claimed`, a decided case 409
// `illegal_state`, nothing left 404). Concrete paths per case, so the shared fake stays as it is.

export const OTHER_ADMIN = '00000000-0000-4000-8000-0000000000b3';
export const REPORT_CASE = '0191a2b3-c4d5-7e6f-8a9b-9c0000000001';
export const OVERDUE_CASE = '0191a2b3-c4d5-7e6f-8a9b-9c0000000002';
export const OTHERS_CASE = '0191a2b3-c4d5-7e6f-8a9b-9c0000000003';
export const MINE_CASE = '0191a2b3-c4d5-7e6f-8a9b-9c0000000004';
export const DECIDED_CASE = '0191a2b3-c4d5-7e6f-8a9b-9c0000000005';
export const BADGE_CASE = '0191a2b3-c4d5-7e6f-8a9b-9c0000000006';
export const GONE_CASE = '0191a2b3-c4d5-7e6f-8a9b-9c0000000099';
// P-0872: chargeback review cases (MOD-10 rule 23), claimed by me: a lost dispute, and one won.
export const CHARGEBACK_CASE = '0191a2b3-c4d5-7e6f-8a9b-9c0000000007';
export const CHARGEBACK_WON_CASE = '0191a2b3-c4d5-7e6f-8a9b-9c0000000008';
export const SUBJECT = '0191a2b3-c4d5-7e6f-8a9b-9d00000abcd1';

const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

type Case = Record<string, unknown> & {
  id: string;
  kind: string;
  status: string;
  priority: number;
  country: string | null;
  sla_due_at: string;
  overdue: boolean;
  claimed_by: { admin_id: string; display_name: string } | null;
  claimed_at: string | null;
  created_at: string;
};

const make = (over: Partial<Case> & Pick<Case, 'id'>): Case => ({
  kind: 'report',
  status: 'queued',
  priority: 3,
  country: 'NG',
  sla_due_at: at(240),
  overdue: false,
  subject: { user_id: SUBJECT, nickname: 'Ada', country: 'NG', erased: false },
  source_table: 'reports',
  source_id: '0191a2b3-c4d5-7e6f-8a9b-9e0000000001',
  report: { public_ref: 'R-1042', reason_key: 'harassment', severity: 3 },
  claimed_by: null,
  claimed_at: null,
  decision: null,
  decided_at: null,
  escalated_at: null,
  pending_approval_id: null,
  // P-0870: only a chargeback review case carries these.
  dispute: null,
  suggestion: null,
  created_at: at(-60),
  ...over,
});

/** P-0807's reasons as the API answers them: each with the decisions the server accepts. */
export const CASE_REASONS = [
  {
    code: 'harassment',
    category: 'harass',
    label_key: 'reasons.harassment',
    member_message_key: 'sanction.message.harassment',
    is_permanent: false,
    allowed_actions: ['dismiss', 'warn', 'restrict', 'suspend', 'ban', 'escalate'],
  },
  {
    code: 'minor',
    category: 'minor',
    label_key: 'reasons.minor',
    member_message_key: 'sanction.message.minor',
    is_permanent: true,
    allowed_actions: ['dismiss', 'ban', 'escalate'],
  },
  {
    code: 'quiet_note',
    category: 'other',
    label_key: 'reasons.quiet_note',
    member_message_key: null,
    is_permanent: false,
    allowed_actions: ['dismiss', 'warn', 'ban', 'escalate'],
  },
];

/** P-0872: the reason a chargeback review case suggests, offered only when a test asks for it. */
export const CHARGEBACK_REASON = {
  code: 'chargeback',
  category: 'other',
  label_key: 'reasons.chargeback',
  member_message_key: 'sanction.chargeback',
  is_permanent: false,
  allowed_actions: ['dismiss', 'restrict', 'suspend'],
};

/** P-0790: safety macros as `GET /macros` lists them; one whose reason no longer fits. */
export const MACRO_FIRST = '0191a2b3-c4d5-7e6f-8a9b-9b0000000001';
export const MACRO_MINOR = '0191a2b3-c4d5-7e6f-8a9b-9b0000000002';
export const MACRO_BROKEN = '0191a2b3-c4d5-7e6f-8a9b-9b0000000003';
const macro = (over: Record<string, unknown>) => ({
  domain: 'safety',
  case_kinds: ['report'],
  member_message_key: null,
  duration_hours: null,
  restriction_scope: null,
  note_template: null,
  is_active: true,
  updated_at: '2026-12-20T10:00:00.000000Z',
  ...over,
});
export const SAFETY_MACROS = [
  macro({
    id: MACRO_FIRST,
    name: 'Harassment, first suspension',
    decision: 'suspend',
    reason_code: 'harassment',
    duration_hours: 72,
    note_template: 'Reported as {public_ref} about {nickname}',
  }),
  macro({
    id: MACRO_MINOR,
    name: 'Under-18 ban',
    decision: 'ban',
    reason_code: 'minor',
    member_message_key: 'sanction.message.minor_custom',
  }),
  macro({
    id: MACRO_BROKEN,
    name: 'Old minor restriction',
    decision: 'restrict',
    reason_code: 'minor',
  }),
];

/** What the next decide answers, for the refusals; `ok` decides (a ban goes for approval). */
export type DecideMode = 'ok' | 'unavailable' | 'claimed_elsewhere';

const DETAIL_EXTRAS = {
  auto_decided: false,
  sampled_for_qa: false,
  qa: null,
  history: [],
  watchers: [],
  watching: false,
  age_check: null,
};

export const answerSafetyCases = (
  console: FakeConsole,
  /** P-0872: the chargeback review cases, and the `chargeback` reason, only when a test asks. */
  options: { chargebackCases?: boolean; chargebackReason?: boolean; ladder?: boolean } = {},
) => {
  const me = { admin_id: ADMIN_ID, display_name: 'Ada Admin' };
  const other = { admin_id: OTHER_ADMIN, display_name: 'Tobi' };
  const cases: Case[] = [
    make({ id: REPORT_CASE, priority: 3, sla_due_at: at(240) }),
    make({
      id: OVERDUE_CASE,
      priority: 5,
      sla_due_at: at(-30),
      overdue: true,
      report: { public_ref: 'R-1043', reason_key: 'threats', severity: 5 },
    }),
    make({
      id: OTHERS_CASE,
      priority: 4,
      status: 'claimed',
      claimed_by: other,
      claimed_at: at(-10),
      report: { public_ref: 'R-1044', reason_key: 'spam', severity: 4 },
    }),
    make({
      id: MINE_CASE,
      priority: 2,
      status: 'claimed',
      claimed_by: me,
      claimed_at: at(-5),
      report: { public_ref: 'R-1045', reason_key: 'fake_profile', severity: 2 },
    }),
    make({
      id: DECIDED_CASE,
      priority: 1,
      status: 'decided',
      decision: 'warn',
      decided_at: at(-2),
      report: { public_ref: 'R-1046', reason_key: 'other', severity: 1 },
    }),
    make({
      id: BADGE_CASE,
      kind: 'badge_review',
      priority: 3,
      source_table: 'badge_applications',
      report: null,
      subject: { user_id: null, nickname: 'Gone', country: null, erased: true },
    }),
    ...(options.chargebackCases
      ? [
          { id: CHARGEBACK_CASE, status: 'lost', closed_at: at(-120) },
          { id: CHARGEBACK_WON_CASE, status: 'won', closed_at: at(-30) },
        ]
      : []
    ).map((dispute, i) =>
      make({
        id: dispute.id,
        kind: 'payment_risk',
        priority: 3,
        status: 'claimed',
        claimed_by: me,
        claimed_at: at(-5),
        source_table: 'disputes',
        source_id: `0191a2b3-c4d5-7e6f-8a9b-7a000000000${i + 1}`,
        report: null,
        dispute: {
          dispute_id: `0191a2b3-c4d5-7e6f-8a9b-7a000000000${i + 1}`,
          provider_dispute_id: `FLW-CB-10${i + 1}`,
          transaction_id: `0191a2b3-c4d5-7e6f-8a9b-7b000000000${i + 1}`,
          amount_usd_cents: 975,
          status: dispute.status,
          closed_at: dispute.closed_at,
        },
        suggestion: { action: 'restrict', source: 'chargeback', reason_code: 'chargeback' },
      }),
    ),
  ];
  const find = (path: string) => cases.find((item) => path.includes(item.id));
  // P-0789: my claimed case carries a history and a watcher; the others the empty extras.
  const extras: Record<string, Record<string, unknown>> = {
    [MINE_CASE]: {
      sampled_for_qa: true,
      history: [
        {
          id: '0191a2b3-c4d5-7e6f-8a9b-9f0000000001',
          action: 'warn',
          reason_code: 'harassment',
          admin: other,
          expires_at: null,
          reverses_action_id: null,
          created_at: at(-60 * 24 * 10),
        },
      ],
      watchers: [other],
      watching: false,
    },
  };
  const state = { decideMode: 'ok' as DecideMode };
  const ordered = (items: Case[], sort: string | null) =>
    [...items].sort((a, b) =>
      sort === 'created_at:desc'
        ? b.created_at.localeCompare(a.created_at)
        : sort === 'sla_due_at:asc'
          ? a.sla_due_at.localeCompare(b.sla_due_at)
          : b.priority - a.priority || a.sla_due_at.localeCompare(b.sla_due_at),
    );

  console.answer('GET /admin/v1/cases', (_body, _state, _path, query) => {
    let items = [...cases];
    for (const key of ['kind', 'status', 'country'] as const) {
      const value = query.get(key);
      if (value) items = items.filter((item) => item[key] === value);
    }
    const priority = query.get('priority');
    if (priority) items = items.filter((item) => item.priority === Number(priority));
    const claimed = query.get('claimed_by');
    if (claimed === 'me') items = items.filter((item) => item.claimed_by?.admin_id === ADMIN_ID);
    if (claimed === 'unclaimed') items = items.filter((item) => item.claimed_by === null);
    const overdue = query.get('overdue');
    if (overdue) items = items.filter((item) => String(item.overdue) === overdue);
    // P-1043 (TRX-819): as the API, a list row carries no `subject.country` and no `dispute`.
    const rows = ordered(items, query.get('sort')).map(({ subject, dispute: _dispute, ...row }) => {
      const { country: _country, ...listed } = subject as Record<string, unknown>;
      return { ...row, subject: listed };
    });
    return {
      status: 200,
      json: {
        items: rows,
        next_cursor: null,
        prev_cursor: null,
        has_more: false,
      },
    };
  });

  const claim = (item: Case) => {
    item.status = 'claimed';
    item.claimed_by = me;
    item.claimed_at = new Date().toISOString();
    return item;
  };

  console.answer('POST /admin/v1/cases/claim-next', (body) => {
    const { kind } = body as { kind: string };
    const next = ordered(
      cases.filter(
        (item) => item.kind === kind && item.claimed_by === null && item.status === 'queued',
      ),
      null,
    )[0];
    return next ? { status: 200, json: claim(next) } : problem(404, 'not_found');
  });

  for (const id of [...cases.map((item) => item.id), GONE_CASE]) {
    console.answer(`GET /admin/v1/cases/${id}`, (_body, _state, path) => {
      const item = find(path);
      return item
        ? { status: 200, json: { ...item, ...DETAIL_EXTRAS, ...extras[item.id] } }
        : problem(404, 'not_found');
    });
    console.answer(`POST /admin/v1/cases/${id}/claim`, (_body, _state, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      if (item.status === 'decided' || item.status === 'closed') {
        return problem(409, 'illegal_state');
      }
      if (item.claimed_by && item.claimed_by.admin_id !== ADMIN_ID) {
        return problem(409, 'already_claimed');
      }
      return { status: 200, json: claim(item) };
    });
    console.answer(`POST /admin/v1/cases/${id}/release`, (_body, _state, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      if (!item.claimed_by) return problem(409, 'illegal_state');
      if (item.claimed_by.admin_id !== ADMIN_ID) return problem(409, 'already_claimed');
      item.status = 'queued';
      item.claimed_by = null;
      item.claimed_at = null;
      return { status: 200, json: item };
    });
  }
  console.answer('GET /admin/v1/macros', (_body, _state, _path, query) => {
    const kind = query.get('case_kind');
    const active = query.get('active');
    return {
      status: 200,
      json: {
        items: SAFETY_MACROS.filter(
          (m) =>
            (!kind || m.case_kinds.includes(kind)) &&
            (active === null || String(m.is_active) === active),
        ),
      },
    };
  });
  // P-1200 (GAP-MOD09-89): the ladder's suggestion per reason, only when a test asks; otherwise
  // the read is a 404 and the panel decides as before (a 422 off the ladder asks why).
  if (options.ladder) {
    for (const item of cases) {
      console.answer(`GET /admin/v1/cases/${item.id}/ladder`, () => ({
        status: 200,
        json: {
          ladder_version: 3,
          items: [
            {
              reason_code: 'harassment',
              category: 'harass',
              suggestion: { step: { action: 'suspend', duration_hours: 72 }, prior: 1 },
            },
            {
              reason_code: 'minor',
              category: 'minor',
              suggestion: { step: { action: 'ban' }, prior: 0 },
            },
            { reason_code: 'quiet_note', category: 'other', suggestion: null },
          ],
        },
      }));
    }
  }
  console.answer('GET /admin/v1/cases/reasons', () => ({
    status: 200,
    json: { items: options.chargebackReason ? [...CASE_REASONS, CHARGEBACK_REASON] : CASE_REASONS },
  }));
  for (const item of cases) {
    console.answer(`POST /admin/v1/cases/${item.id}/decide`, (body) => {
      const sent = body as {
        decision: string;
        off_ladder_reason?: string;
        duration_hours?: number;
      };
      if (state.decideMode === 'unavailable') return problem(503, 'dependency_unavailable');
      if (state.decideMode === 'claimed_elsewhere' || item.claimed_by?.admin_id !== ADMIN_ID) {
        return problem(409, 'already_claimed');
      }
      // Rule 26 as the API applies it: the ladder suggests 72 hours for a suspension.
      if (sent.decision === 'suspend' && sent.duration_hours !== 72 && !sent.off_ladder_reason) {
        return problem(422, 'validation', {
          errors: [
            { path: 'off_ladder_reason', code: 'required', message: 'The ladder suggests…' },
          ],
        });
      }
      if (sent.decision === 'ban') {
        item.pending_approval_id = '0191a2b3-c4d5-7e6f-8a9b-9a0000000001';
        return {
          status: 202,
          json: {
            approval_id: item.pending_approval_id,
            status: 'pending',
            expires_at: at(60 * 24),
          },
        };
      }
      item.status = sent.decision === 'escalate' ? 'queued' : 'decided';
      item.decision = sent.decision;
      item.decided_at = new Date().toISOString();
      return { status: 200, json: item };
    });
    for (const method of ['PUT', 'DELETE'] as const) {
      console.answer(`${method} /admin/v1/cases/${item.id}/watch`, () => {
        const watching = method === 'PUT';
        extras[item.id] = {
          ...extras[item.id],
          watching,
          watchers: watching ? [other, me] : [other],
        };
        return { status: 200, json: { case_id: item.id, watching } };
      });
    }
  }

  /** Another admin claims a case behind the page's back, for the 409 case. */
  const claimElsewhere = (id: string) => {
    const item = cases.find((c) => c.id === id);
    if (item) {
      item.status = 'claimed';
      item.claimed_by = other;
      item.claimed_at = new Date().toISOString();
    }
  };
  return { cases, claimElsewhere, state };
};
