import { describe, expect, test } from 'bun:test';
import {
  AdminEmailSuppressionListQuerySchema,
  AdminEmailSuppressionRemoveSchema,
  AdminEmailSuppressionSearchSchema,
  AdminNotificationLogListQuerySchema,
  AdminTrustedContactMessageListQuerySchema,
  NOTIFICATION_LOG_DAYS,
  NOTIFICATION_LOG_DEFAULT_HOURS,
} from './notification-logs';

// MOD-11-API-06 (GAP-MOD11-22 to -26): the A26 log queries and the suppression bodies.

describe('A26 log schemas', () => {
  test('rule 20: 90 days, 24 hours by default', () => {
    expect(NOTIFICATION_LOG_DAYS).toBe(90);
    expect(NOTIFICATION_LOG_DEFAULT_HOURS).toBe(24);
  });

  test('the notification log query: newest first, filters checked', () => {
    expect(AdminNotificationLogListQuerySchema.parse({})).toEqual({
      limit: 50,
      sort: 'created_at:desc',
    });
    // The bare field is its first direction.
    expect(AdminNotificationLogListQuerySchema.parse({ sort: 'created_at' }).sort).toBe(
      'created_at:desc',
    );
    const full = {
      sort: 'created_at:asc',
      template_code: 'N18',
      channel: 'sms',
      status: 'failed',
      provider: 'termii',
      user_id: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-02T00:00:00+01:00',
    };
    expect(AdminNotificationLogListQuerySchema.parse(full)).toMatchObject(full);
    for (const bad of [
      { template_code: 'X1' },
      { channel: 'fax' },
      { status: 'lost' },
      { provider: '' },
      { user_id: 'nobody' },
      { from: 'yesterday' },
      { sort: 'id:desc' },
    ]) {
      expect(AdminNotificationLogListQuerySchema.safeParse(bad).success).toBe(false);
    }
  });

  test('the suppression list: newest first, one reason', () => {
    expect(AdminEmailSuppressionListQuerySchema.parse({ reason: 'complaint' })).toEqual({
      limit: 50,
      sort: 'created_at:desc',
      reason: 'complaint',
    });
    expect(AdminEmailSuppressionListQuerySchema.safeParse({ reason: 'spam' }).success).toBe(false);
    // No ascending sort: only one listed.
    expect(AdminEmailSuppressionListQuerySchema.safeParse({ sort: 'created_at:asc' }).success).toBe(
      false,
    );
  });

  test('search and remove: the address in the body, trimmed and lower-cased; nothing else', () => {
    expect(AdminEmailSuppressionSearchSchema.parse({ email: ' Ada@Example.TEST ' })).toEqual({
      email: 'ada@example.test',
    });
    expect(AdminEmailSuppressionSearchSchema.safeParse({ email: 'not-an-address' }).success).toBe(
      false,
    );
    expect(
      AdminEmailSuppressionSearchSchema.safeParse({ email: 'a@example.test', id: 'x' }).success,
    ).toBe(false);
    const reason = 'the member asked for mail again';
    expect(AdminEmailSuppressionRemoveSchema.parse({ email: 'A@example.test', reason })).toEqual({
      email: 'a@example.test',
      reason,
    });
    // A reason is required (rule 5).
    expect(AdminEmailSuppressionRemoveSchema.safeParse({ email: 'a@example.test' }).success).toBe(
      false,
    );
    expect(
      AdminEmailSuppressionRemoveSchema.safeParse({ email: 'a@example.test', reason: 'no' })
        .success,
    ).toBe(false);
  });

  test('the trusted-contact query', () => {
    const query = { kind: 'reply_yes', direction: 'inbound', status: 'sent' };
    expect(AdminTrustedContactMessageListQuerySchema.parse(query)).toMatchObject(query);
    for (const bad of [{ kind: 'reply_maybe' }, { direction: 'sideways' }, { status: 'x' }]) {
      expect(AdminTrustedContactMessageListQuerySchema.safeParse(bad).success).toBe(false);
    }
  });
});
