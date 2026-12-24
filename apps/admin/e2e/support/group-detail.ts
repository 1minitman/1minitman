import { problem, type FakeConsole } from './console-api';

// A18's group detail (P-0896) on the fake API: "Lagos Book Club" with an owner, two admins and
// members in several states, and "Quiet Corner", whose only admin left (so no transfer). The
// members route filters by role and status and keeps the API's order (owner, admins, members,
// oldest first). Transfer swaps the owner and the chosen admin, as the API does in one statement;
// "Chi" stopped being an admin meanwhile (409 `group_role_required`); "Kemi" became the owner
// meanwhile, so removing her is 409 `owner_cannot_leave`. Never a message.

export const CLUB = '0191a2b3-c4d5-7e6f-8a9b-620000000001';
export const QUIET = '0191a2b3-c4d5-7e6f-8a9b-620000000002';
export const MISSING = '0191a2b3-c4d5-7e6f-8a9b-620000000009';

export const TOLU = '0191a2b3-c4d5-7e6f-8a9b-6f0000000001';
export const BAYO = '0191a2b3-c4d5-7e6f-8a9b-6f0000000002';
export const CHI = '0191a2b3-c4d5-7e6f-8a9b-6f0000000003';
export const KEMI = '0191a2b3-c4d5-7e6f-8a9b-6f0000000004';
export const GONE = '0191a2b3-c4d5-7e6f-8a9b-6f00000000d5';
export const DAYO = '0191a2b3-c4d5-7e6f-8a9b-6f0000000006';
export const EFE = '0191a2b3-c4d5-7e6f-8a9b-6f0000000007';
export const FOLA = '0191a2b3-c4d5-7e6f-8a9b-6f0000000008';
export const IDA = '0191a2b3-c4d5-7e6f-8a9b-6f0000000010';

type Member = {
  user_id: string;
  nickname: string | null;
  role: 'owner' | 'admin' | 'member';
  status: string;
  tier: string;
  joined_at: string | null;
};

const RANK = { owner: 0, admin: 1, member: 2 } as const;
const day = (n: number) => `2026-12-${String(n).padStart(2, '0')}T09:00:00.000Z`;

const detail = (over: Record<string, unknown>) => ({
  description: 'Readers who meet once a month.',
  city_id: 17,
  city_name: 'Lagos',
  join_rule: 'public',
  post_rule: 'premium_plus',
  status: 'active',
  max_members: 500,
  created_at: day(1),
  topic: 'books',
  icon_key: null,
  slug: null,
  review_note_key: null,
  rename_requested_at: null,
  flagged_message_count: 2,
  report_count: 1,
  event_count: 3,
  ...over,
});

export const answerGroupDetail = (console: FakeConsole) => {
  const club: Member[] = [
    {
      user_id: TOLU,
      nickname: 'Tolu',
      role: 'owner',
      status: 'active',
      tier: 'CLASSIC',
      joined_at: day(1),
    },
    {
      user_id: CHI,
      nickname: 'Chi',
      role: 'admin',
      status: 'active',
      tier: 'ACTIVE',
      joined_at: day(2),
    },
    {
      user_id: BAYO,
      nickname: 'Bayo',
      role: 'admin',
      status: 'active',
      tier: 'SUPER',
      joined_at: day(3),
    },
    {
      user_id: KEMI,
      nickname: 'Kemi',
      role: 'member',
      status: 'active',
      tier: 'ACTIVE',
      joined_at: day(4),
    },
    {
      user_id: GONE,
      nickname: null,
      role: 'member',
      status: 'active',
      tier: 'BASIC',
      joined_at: day(5),
    },
    {
      user_id: DAYO,
      nickname: 'Dayo',
      role: 'member',
      status: 'left',
      tier: 'ACTIVE',
      joined_at: day(6),
    },
    {
      user_id: EFE,
      nickname: 'Efe',
      role: 'member',
      status: 'pending_approval',
      tier: 'ACTIVE',
      joined_at: null,
    },
  ];
  const quiet: Member[] = [
    {
      user_id: FOLA,
      nickname: 'Fola',
      role: 'owner',
      status: 'active',
      tier: 'SUPER',
      joined_at: day(1),
    },
    {
      user_id: IDA,
      nickname: 'Ida',
      role: 'admin',
      status: 'left',
      tier: 'ACTIVE',
      joined_at: day(2),
    },
  ];
  const groups: Record<string, { members: Member[]; base: Record<string, unknown> }> = {
    [CLUB]: {
      members: club,
      base: detail({
        id: CLUB,
        name: 'Lagos Book Club',
        rules: [
          { position: 1, text: 'Be kind' },
          { position: 2, text: 'No selling' },
        ],
      }),
    },
    [QUIET]: {
      members: quiet,
      base: detail({
        id: QUIET,
        name: 'Quiet Corner',
        rules: [],
        report_count: 0,
        flagged_message_count: 0,
        event_count: 0,
      }),
    },
  };

  const view = (id: string) => {
    const { members, base } = groups[id]!;
    const ownerRow = members.find((m) => m.role === 'owner' && m.status === 'active')!;
    const active = members.filter((m) => m.status === 'active');
    const byStatus: Record<string, number> = {};
    for (const m of members) byStatus[m.status] = (byStatus[m.status] ?? 0) + 1;
    return {
      ...base,
      owner_id: ownerRow.user_id,
      owner_nickname: ownerRow.nickname,
      owner_role: ownerRow.tier,
      member_count: active.length,
      member_counts: {
        by_role: {
          owner: active.filter((m) => m.role === 'owner').length,
          admin: active.filter((m) => m.role === 'admin').length,
          member: active.filter((m) => m.role === 'member').length,
        },
        by_status: byStatus,
      },
    };
  };
  const ordered = (members: Member[]) =>
    [...members].sort(
      (a, b) =>
        RANK[a.role] - RANK[b.role] || (a.joined_at ?? '9').localeCompare(b.joined_at ?? '9'),
    );

  console.answer(`GET /admin/v1/groups/${MISSING}`, () => problem(404, 'not_found'));
  for (const id of Object.keys(groups)) {
    console.answer(`GET /admin/v1/groups/${id}`, () => ({ status: 200, json: view(id) }));
    console.answer(`GET /admin/v1/groups/${id}/members`, (_body, _state, _path, query) => {
      let items = ordered(groups[id]!.members);
      const role = query.get('role');
      if (role) items = items.filter((m) => m.role === role);
      const status = query.get('status');
      if (status) items = items.filter((m) => m.status === status);
      return { status: 200, json: { items, next_cursor: null, has_more: false } };
    });
    console.answer(`POST /admin/v1/groups/${id}/pause`, () => {
      groups[id]!.base.status = 'paused';
      return { status: 200, json: view(id) };
    });
    console.answer(`POST /admin/v1/groups/${id}/transfer`, (body) => {
      const { user_id } = body as { user_id: string };
      const members = groups[id]!.members;
      const chosen = members.find((m) => m.user_id === user_id);
      if (user_id === CHI) {
        // Another moderator made Chi a plain member while the dialog was open.
        chosen!.role = 'member';
        return problem(409, 'group_role_required');
      }
      if (!chosen || chosen.role !== 'admin' || chosen.status !== 'active') {
        return problem(409, 'group_role_required');
      }
      const previous = members.find((m) => m.role === 'owner' && m.status === 'active')!;
      previous.role = 'admin';
      chosen.role = 'owner';
      return { status: 200, json: view(id) };
    });
    for (const m of groups[id]!.members) {
      console.answer(`POST /admin/v1/groups/${id}/members/${m.user_id}/remove`, () => {
        if (m.user_id === KEMI) {
          // Kemi was made the owner meanwhile.
          return problem(409, 'owner_cannot_leave');
        }
        if (m.role === 'owner') return problem(409, 'owner_cannot_leave');
        m.status = 'removed';
        return { status: 200, json: view(id) };
      });
    }
  }
  return { groups };
};
