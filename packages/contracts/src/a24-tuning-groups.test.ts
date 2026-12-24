import { describe, expect, test } from 'bun:test';
import { A24_TUNING_GROUPS, a24TuningGroupOf } from './schemas/a24-tuning';

// The A24 tuning groups (P-0892): each `group_key` and each named key in at most one group, and a
// key's own placing before its `group_key`'s. Every seeded key landing in exactly one group, and
// A24's keys in A24's groups, are proven on a migrated database by platform-config's
// `a24-tuning-groups.integration.test.ts`.

const row = (key: string, group_key: string | null) => ({ key, group_key });

describe('A24 tuning groups', () => {
  test('a group_key, and a named key, belong to at most one group', () => {
    const groupKeys = A24_TUNING_GROUPS.flatMap((group) => [...group.groupKeys]);
    expect(new Set(groupKeys).size).toBe(groupKeys.length);
    const keys = A24_TUNING_GROUPS.flatMap((group) => [...group.keys]);
    expect(new Set(keys).size).toBe(keys.length);
    expect(A24_TUNING_GROUPS.map((group) => group.id)).not.toContain('other');
  });

  test('by the key first, then its group_key, else other', () => {
    expect(a24TuningGroupOf(row('discovery.daily_cap.basic', 'discovery'))).toBe('discovery');
    expect(a24TuningGroupOf(row('nickname.hold_days', 'nickname'))).toBe('presence');
    expect(a24TuningGroupOf(row('prompts.remove_undo_seconds', 'prompts'))).toBe('presence');
    expect(a24TuningGroupOf(row('otp.ttl_minutes', 'otp'))).toBe('auth');
    expect(a24TuningGroupOf(row('export.link_valid_days', 'privacy'))).toBe('billing');
    // The key's own placing wins even over a group_key another group names.
    expect(a24TuningGroupOf(row('export.link_valid_days', 'discovery'))).toBe('billing');
    expect(a24TuningGroupOf(row('privacy.something', 'privacy'))).toBe('other');
    expect(a24TuningGroupOf(row('admin.session_idle', 'admin'))).toBe('other');
    expect(a24TuningGroupOf(row('x.y', null))).toBe('other');
    expect(a24TuningGroupOf(row('x.y', ''))).toBe('other');
  });
});
