import { describe, expect, test } from 'bun:test';
import { AccountStandingSchema, AppealCreateSchema } from './member-account-status';
import { AdminSanctionReasonPatchSchema, AdminSanctionReasonSchema } from './admin-safety';

// P-1483 (TRX-1258; GAP-MOD09-103): a warning's own member text. The member app parses account
// status with AccountStandingSchema, which drops fields it does not declare, so the warning's
// `member_warning_key` must be declared for the app to see it.

const standing = (warning: Record<string, unknown>) => ({
  status: 'active',
  restriction: null,
  appeal: null,
  can_appeal: false,
  appeal_until: null,
  appeal_reply_hours: 48,
  credited_days: 0,
  actions: ['help'],
  age_check: null,
  warnings: [
    {
      id: '0194a9a0-0000-7000-8000-000000000001',
      created_at: '2027-01-02T08:00:00.000Z',
      message_key: 'sanction.harassment',
      appeal: null,
      can_appeal: true,
      appeal_until: '2027-01-16T08:00:00.000Z',
      ...warning,
    },
  ],
  legal: { pending: [] },
});

describe('AccountStanding: warnings[].member_warning_key (P-1483)', () => {
  test('kept when set, kept as null, and optional for a response from before it', () => {
    const parsed = (warning: Record<string, unknown>) =>
      AccountStandingSchema.parse(standing(warning)).warnings[0]!;
    expect(parsed({ member_warning_key: 'sanction.warning.harassment' }).member_warning_key).toBe(
      'sanction.warning.harassment',
    );
    expect(parsed({ member_warning_key: null }).member_warning_key).toBeNull();
    expect('member_warning_key' in parsed({})).toBe(false);
    // An undeclared field is still dropped: the declaration is what lets the key through.
    expect('other_key' in parsed({ other_key: 'x' })).toBe(false);
    expect(AccountStandingSchema.safeParse(standing({ member_warning_key: 7 })).success).toBe(
      false,
    );
  });
});

describe('A16 reasons: member_warning_key (P-1483)', () => {
  test('read as a key or null; a patch sets, clears or leaves it, as a catalogue key only', () => {
    const reason = {
      code: 'harassment',
      category: 'harass',
      label_key: 'reason.sanction.harassment',
      member_message_key: 'sanction.harassment',
      member_warning_key: 'sanction.warning.harassment',
      is_permanent: false,
      is_active: true,
      sort: 3,
      etag: 'e',
      pending_approval_id: null,
    };
    expect(AdminSanctionReasonSchema.parse(reason).member_warning_key).toBe(
      'sanction.warning.harassment',
    );
    const patch = (value: unknown) =>
      AdminSanctionReasonPatchSchema.safeParse({
        reason: 'a synthetic reason',
        member_warning_key: value,
      });
    expect([
      patch('sanction.warning.custom').success,
      patch(null).success,
      patch('Your account is warned').success,
    ]).toEqual([true, true, false]);
  });
});

describe('AppealCreate: exactly one of a restriction and a warning', () => {
  test('one is accepted; both or neither is refused on restriction_id', () => {
    const id = '0194a9a0-0000-7000-8000-000000000002';
    const text = 'I did not send that message.';
    const paths = (body: Record<string, unknown>) => {
      const parsed = AppealCreateSchema.safeParse({ text, ...body });
      return parsed.success ? 'ok' : parsed.error.issues.map((issue) => issue.path.join('.'));
    };
    expect({
      restriction: paths({ restriction_id: id }),
      warning: paths({ moderation_action_id: id }),
      both: paths({ restriction_id: id, moderation_action_id: id }),
      neither: paths({}),
    }).toEqual({
      restriction: 'ok',
      warning: 'ok',
      both: ['restriction_id'],
      neither: ['restriction_id'],
    });
  });
});
