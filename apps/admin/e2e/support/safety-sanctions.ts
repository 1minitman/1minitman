import { problem, type FakeConsole } from './console-api';

/** The ladder's categories, in seed order (`SANCTION_CATEGORIES`; the e2e run loads no package). */
const SANCTION_CATEGORIES = [
  'minor',
  'fake',
  'harass',
  'photos',
  'money',
  'offline',
  'contact_details',
  'other',
  'abuse_rule',
  'chargeback',
  'ban_evasion',
] as const;

// A16's sanctions ladder and reason codes (P-0794) on the fake API. The ladder starts complete
// at version 7, or as seeded (only `minor` has a step, GAP-MOD09-13) when told to; its PUT is 202
// with an approval request, 412 unless If-Match is the version quoted. The reason codes are a few
// of the seeded rows plus a retired one; POST is 202 or 409 for a code in use; PATCH is 202, 412
// unless If-Match is the row's etag quoted, and 409 `illegal_state` when told a macro uses it.

export const LADDER_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-b20000000001';
export const REASON_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-b20000000002';

const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

type Step = { action: string; duration_hours?: number; scope?: string[] };
type Category = { lookback_days: number | null; steps: Step[] };

const completeLadder = (): Record<string, Category> =>
  Object.fromEntries(
    SANCTION_CATEGORIES.map((category) => [
      category,
      category === 'minor'
        ? { lookback_days: null, steps: [{ action: 'ban' }] }
        : category === 'harass'
          ? {
              lookback_days: 365,
              steps: [
                { action: 'warn' },
                { action: 'restrict', duration_hours: 72, scope: ['new_conversations'] },
                { action: 'ban' },
              ],
            }
          : { lookback_days: 180, steps: [{ action: 'warn' }, { action: 'suspend' }] },
    ]),
  );

const seededLadder = (): Record<string, Category> =>
  Object.fromEntries(
    SANCTION_CATEGORIES.map((category) => [
      category,
      category === 'minor'
        ? { lookback_days: null, steps: [{ action: 'ban' }] }
        : { lookback_days: null, steps: [] },
    ]),
  );

type Reason = {
  code: string;
  category: string;
  label_key: string;
  member_message_key: string | null;
  /** P-1483: a warning's own member text. */
  member_warning_key: string | null;
  is_permanent: boolean;
  is_active: boolean;
  sort: number;
  etag: string;
  /** P-1204 (GAP-MOD09-93): the change waiting for approval, if any. */
  pending_approval_id: string | null;
};

const reason = (over: Partial<Reason> & Pick<Reason, 'code' | 'category'>): Reason => ({
  label_key: `reason.sanction.${over.code}`,
  member_message_key: null,
  member_warning_key: null,
  is_permanent: false,
  is_active: true,
  sort: 0,
  etag: `etag-${over.code}`,
  pending_approval_id: null,
  ...over,
});

export const answerSafetySanctions = (
  console: FakeConsole,
  /** `pending`: P-1204, changes already waiting for approval when the page opens. */
  options: { seeded?: boolean; pending?: { ladder?: boolean; reasons?: string[] } } = {},
) => {
  const ladder = {
    version: options.seeded ? 1 : 7,
    categories: options.seeded ? seededLadder() : completeLadder(),
    // P-1204 (GAP-MOD09-93): a change waiting for approval, if any; an accepted one sets it.
    pending_approval_id: (options.pending?.ladder ? LADDER_APPROVAL : null) as string | null,
  };
  const reasons: Reason[] = [
    reason({
      code: 'money_request',
      category: 'money',
      member_message_key: 'sanction.money_request',
      sort: 1,
    }),
    reason({
      code: 'harassment',
      category: 'harass',
      member_warning_key: 'sanction.warning.harassment',
      sort: 3,
    }),
    reason({
      code: 'fake_identity',
      category: 'fake',
      member_warning_key: 'sanction.warning.identity_doubt',
      sort: 4,
    }),
    reason({
      code: 'minor',
      category: 'minor',
      member_message_key: 'sanction.minor',
      sort: 7,
    }),
    reason({ code: 'old_rudeness', category: 'harass', is_active: false, sort: 20 }),
  ];
  for (const item of reasons) {
    if (options.pending?.reasons?.includes(item.code)) item.pending_approval_id = REASON_APPROVAL;
  }
  const state = { macroUsesIt: false };
  const accepted = (id: string) => ({
    status: 202,
    json: { approval_id: id, status: 'pending', expires_at: at(48 * 60) },
  });

  console.answer('GET /admin/v1/sanctions/ladder', () => ({ status: 200, json: ladder }));
  console.answer('PUT /admin/v1/sanctions/ladder', (_body, fake) => {
    if (fake.calls.at(-1)?.ifMatch !== `"${ladder.version}"`) {
      return problem(412, 'precondition_failed');
    }
    ladder.pending_approval_id = LADDER_APPROVAL;
    return accepted(LADDER_APPROVAL);
  });

  console.answer('GET /admin/v1/sanctions/reasons', () => ({
    status: 200,
    json: { items: [...reasons].sort((a, b) => a.sort - b.sort) },
  }));
  console.answer('POST /admin/v1/sanctions/reasons', (body) => {
    const sent = body as { code: string };
    if (reasons.some((item) => item.code === sent.code)) return problem(409, 'duplicate');
    return accepted(REASON_APPROVAL);
  });
  for (const item of reasons) {
    console.answer(`PATCH /admin/v1/sanctions/reasons/${item.code}`, (_body, fake) => {
      if (fake.calls.at(-1)?.ifMatch !== `"${item.etag}"`) {
        return problem(412, 'precondition_failed');
      }
      if (state.macroUsesIt) return problem(409, 'illegal_state');
      item.pending_approval_id = REASON_APPROVAL;
      return accepted(REASON_APPROVAL);
    });
  }

  /** Another admin's change was approved behind the page's back, for the 412 cases. */
  const changeElsewhere = () => {
    ladder.version += 1;
    for (const item of reasons) item.etag = `${item.etag}-2`;
  };
  return { ladder, reasons, state, changeElsewhere };
};
