import { problem, type FakeConsole } from './console-api';

// A16's appeals (P-0793) on the fake API: a waiting appeal on a restriction, one in review on a
// ban, one the signed-in admin decided originally (rule 24), and an upheld one. The list's filters
// and default order (oldest due first); claim (409 for another claimer when told to); decide
// (overturning a ban: 202, the unban approval); and the screenshots, opened with a reason (503
// when told to). Concrete paths per appeal, so the shared fake stays as it is.

export const WAITING_APPEAL = '0191a2b3-c4d5-7e6f-8a9b-b10000000001';
export const BAN_APPEAL = '0191a2b3-c4d5-7e6f-8a9b-b10000000002';
export const MINE_APPEAL = '0191a2b3-c4d5-7e6f-8a9b-b10000000003';
export const DECIDED_APPEAL = '0191a2b3-c4d5-7e6f-8a9b-b10000000004';
export const GONE_APPEAL = '0191a2b3-c4d5-7e6f-8a9b-b10000000099';
export const APPEAL_CASE = '0191a2b3-c4d5-7e6f-8a9b-b20000000001';
export const UNBAN_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-b30000000001';

const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const ADMIN = { id: '0191a2b3-c4d5-7e6f-8a9b-b40000000001', display_name: 'Ngozi Eze' };

type Appeal = Record<string, unknown> & {
  id: string;
  public_ref: string;
  status: string;
  can_decide: boolean;
  sla_due_at: string | null;
  created_at: string;
  target: Record<string, unknown>;
};

const make = (over: Partial<Appeal> & Pick<Appeal, 'id' | 'public_ref'>): Appeal => ({
  member: {
    user_id: '0191a2b3-c4d5-7e6f-8a9b-b50000000001',
    nickname: 'Ada',
    country: 'NG',
    erased: false,
  },
  status: 'submitted',
  target: {
    type: 'restriction',
    restriction_id: '0191a2b3-c4d5-7e6f-8a9b-b60000000001',
    kind: 'restricted',
    starts_at: at(-2000),
    ends_at: at(5000),
    lifted_at: null,
  },
  original: {
    action: 'restrict',
    reason_code: 'harassment',
    decided_by: ADMIN,
    decided_at: at(-2000),
  },
  excerpt: 'I was answering a question, not harassing anyone.',
  case_id: APPEAL_CASE,
  sla_due_at: at(600),
  overdue: false,
  claimed_at: null,
  can_decide: true,
  created_at: at(-300),
  text: 'I was answering a question, not harassing anyone. Please look at the whole chat.',
  original_note: 'Repeated messages after being asked to stop.',
  history: [
    {
      id: '0191a2b3-c4d5-7e6f-8a9b-b70000000001',
      action: 'restrict',
      reason_code: 'harassment',
      admin: ADMIN,
      expires_at: at(5000),
      reverses_action_id: null,
      created_at: at(-2000),
    },
  ],
  evidence_count: 2,
  decided_by: null,
  decided_at: null,
  decision_note: null,
  member_message_key: null,
  ...over,
});

export const APPEAL_EVIDENCE = {
  items: [
    {
      id: '0191a2b3-c4d5-7e6f-8a9b-b80000000001',
      caption: 'The question they asked me',
      media: {
        media_id: '0191a2b3-c4d5-7e6f-8a9b-b80000000002',
        url: 'https://media.example.test/e1.jpg',
        url_expires_at: at(10),
        frozen: true,
      },
    },
  ],
  watermark: { display_name: 'Ada Admin', opened_at: at(0) },
  idle_close_minutes: 10,
};

export const answerSafetyAppeals = (console: FakeConsole) => {
  const appeals: Appeal[] = [
    make({ id: WAITING_APPEAL, public_ref: 'A-301' }),
    make({
      id: BAN_APPEAL,
      public_ref: 'A-302',
      status: 'in_review',
      claimed_at: at(-20),
      overdue: true,
      sla_due_at: at(-60),
      created_at: at(-3000),
      target: {
        type: 'restriction',
        restriction_id: '0191a2b3-c4d5-7e6f-8a9b-b60000000002',
        kind: 'banned',
        starts_at: at(-4000),
        ends_at: null,
        lifted_at: null,
      },
      original: { action: 'ban', reason_code: 'scam', decided_by: ADMIN, decided_at: at(-4000) },
    }),
    make({ id: MINE_APPEAL, public_ref: 'A-303', can_decide: false, created_at: at(-100) }),
    make({
      id: DECIDED_APPEAL,
      public_ref: 'A-304',
      status: 'upheld',
      can_decide: false,
      sla_due_at: null,
      created_at: at(-9000),
      target: { type: 'warning', moderation_action_id: '0191a2b3-c4d5-7e6f-8a9b-b90000000001' },
      original: { action: 'warn', reason_code: 'spam', decided_by: null, decided_at: at(-9000) },
      decided_by: ADMIN,
      decided_at: at(-8000),
      decision_note: 'The messages were spam.',
      member_message_key: 'appeal.upheld',
    }),
  ];
  const state = { claimedElsewhere: false, evidenceDown: false };
  const find = (path: string) => appeals.find((item) => path.includes(item.id));

  console.answer('GET /admin/v1/appeals', (_body, _state, _path, query) => {
    let items = [...appeals];
    const status = query.get('status');
    if (status) items = items.filter((item) => item.status === status);
    const kind = query.get('sanction_kind');
    if (kind) {
      items = items.filter((item) =>
        kind === 'warning' ? item.target.type === 'warning' : item.target.kind === kind,
      );
    }
    items.sort((a, b) =>
      query.get('sort') === 'created_at:desc'
        ? b.created_at.localeCompare(a.created_at)
        : a.sla_due_at === b.sla_due_at
          ? 0
          : a.sla_due_at === null
            ? 1
            : b.sla_due_at === null
              ? -1
              : a.sla_due_at < b.sla_due_at
                ? -1
                : 1,
    );
    return { status: 200, json: { items, next_cursor: null, prev_cursor: null, has_more: false } };
  });

  for (const id of [...appeals.map((item) => item.id), GONE_APPEAL]) {
    console.answer(`GET /admin/v1/appeals/${id}`, (_body, _fake, path) => {
      const item = find(path);
      return item ? { status: 200, json: item } : problem(404, 'not_found');
    });
    console.answer(`POST /admin/v1/appeals/${id}/claim`, (_body, _fake, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      if (!item.can_decide) return problem(409, 'illegal_state', { cause: 'original_decider' });
      if (state.claimedElsewhere) return problem(409, 'already_claimed');
      if (item.status !== 'submitted') return problem(409, 'illegal_state');
      Object.assign(item, { status: 'in_review', claimed_at: at(0) });
      return { status: 200, json: item };
    });
    console.answer(`POST /admin/v1/appeals/${id}/decide`, (body, _fake, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      if (item.status !== 'in_review') return problem(409, 'illegal_state');
      const sent = body as { decision: string; decision_note: string; member_message_key: string };
      if (sent.decision === 'overturn' && item.target.kind === 'banned') {
        return {
          status: 202,
          json: { approval_id: UNBAN_APPROVAL, status: 'pending', expires_at: at(48 * 60) },
        };
      }
      Object.assign(item, {
        status: sent.decision === 'uphold' ? 'upheld' : 'overturned',
        decided_by: { id: '0191a2b3-c4d5-7e6f-8a9b-b40000000009', display_name: 'Ada Admin' },
        decided_at: at(0),
        decision_note: sent.decision_note,
        member_message_key: sent.member_message_key,
      });
      return { status: 200, json: item };
    });
    console.answer(`POST /admin/v1/appeals/${id}/evidence`, (_body, _fake, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      if (state.evidenceDown) return problem(503, 'dependency_unavailable');
      return { status: 200, json: { ...APPEAL_EVIDENCE, appeal_id: item.id } };
    });
  }
  return { appeals, state };
};
