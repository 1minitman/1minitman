import type { Standing } from './standing';

// The member's standing (MOD-05-MOB-01, P-0715). Synthetic ids only.
export const RESTRICTION_ID = '0190f0f0-0000-7000-8000-0000000000c1';
export const STANDING = (over: Partial<Standing> = {}): Standing =>
  ({
    status: 'suspended',
    restriction: {
      id: RESTRICTION_ID,
      kind: 'suspended',
      scope: [],
      ends_at: '2026-12-28T00:00:00.000Z',
      message_key: null,
      reason_category: null,
    },
    appeal: null,
    can_appeal: true,
    appeal_until: '2027-01-10T00:00:00.000Z',
    appeal_reply_hours: 48,
    credited_days: 0,
    actions: ['appeal', 'export', 'help', 'sign_out'],
    age_check: null,
    warnings: [],
    legal: null,
    ...over,
  }) as Standing;
