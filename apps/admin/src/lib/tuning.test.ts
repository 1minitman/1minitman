import { describe, expect, it } from 'vitest';
import type { RemoteKey } from './remote-config';
import { INACTIVE_AT_LAUNCH, impactKeyOf, tuningSearch, tuningSections } from './tuning';

const row = (key: string, group_key: string | null): RemoteKey => ({
  key,
  value: 1,
  value_type: 'int',
  description: key,
  is_public: false,
  source_ref: null,
  version: 1,
  permission_key: 'config.remote',
  min_value: null,
  max_value: null,
  unit: null,
  group_key,
  updated_by: null,
  updated_at: '2026-12-24T10:00:00Z',
});

describe('the tuning screen', () => {
  it('keeps a well-formed key in the URL only', () => {
    expect(tuningSearch({ key: 'discovery.daily_cap.basic' })).toEqual({
      key: 'discovery.daily_cap.basic',
    });
    expect(tuningSearch({ key: 'Bad Key' })).toEqual({});
    expect(tuningSearch({ key: 'x' })).toEqual({});
    expect(tuningSearch({})).toEqual({});
  });

  it("lists every key once, in A24's groups and order, then Other; A to Z inside", () => {
    const rows = [
      row('admin.session_idle', 'admin'),
      row('otp.ttl_minutes', 'otp'),
      row('discovery.pass_undo_seconds', 'discovery'),
      row('discovery.daily_cap.basic', 'discovery'),
      row('export.link_valid_days', 'privacy'),
      row('privacy.retention_days', 'privacy'),
      row('nickname.hold_days', 'nickname'),
      row('billing.grace_days', 'billing'),
      row('loose.key', null),
    ];
    const sections = tuningSections(rows);
    expect(sections.map((section) => section.id)).toEqual([
      'discovery',
      'presence',
      'billing',
      'auth',
      'other',
    ]);
    expect(sections[0]!.rows.map((item) => item.key)).toEqual([
      'discovery.daily_cap.basic',
      'discovery.pass_undo_seconds',
    ]);
    expect(sections[2]!.rows.map((item) => item.key)).toEqual([
      'billing.grace_days',
      'export.link_valid_days',
    ]);
    expect(sections.at(-1)!.rows.map((item) => item.key)).toEqual([
      'admin.session_idle',
      'loose.key',
      'privacy.retention_days',
    ]);
    expect(sections.flatMap((section) => section.rows)).toHaveLength(rows.length);
    expect(tuningSections([])).toEqual([]);
  });

  it('greys the deferred Gold carrier keys only, and has an impact line for the daily caps', () => {
    expect([...INACTIVE_AT_LAUNCH].sort()).toEqual([
      'gold.carrier_recheck_days',
      'gold.sim_swap_hold_hours',
    ]);
    expect(impactKeyOf('discovery.daily_cap.basic')).toBe('admin.remote.tuning_impact_basic');
    expect(impactKeyOf('discovery.daily_cap.verified_free')).toBe(
      'admin.remote.tuning_impact_verified_free',
    );
    expect(impactKeyOf('discovery.pass_undo_seconds')).toBeUndefined();
  });
});
