import { describe, expect, test } from 'vitest';
import {
  ACTION_ORDER,
  APPROVAL_ACTIONS,
  ACTION_PERMISSIONS,
  availableActions,
  endOfDay,
  liveOf,
  permanentAllowed,
  reasonsFor,
  type Reason,
} from './member-actions';

// A11's pure parts (MOD-05-ADM-03, P-0690): the actions offered and the reasons each lists.

const ALL = () => true;
const active = { status: 'active', live: [] };
const wideOnline = { wide: true, online: true };

const reason = (code: string, allowed: Reason['allowed_actions'], permanent = false): Reason => ({
  code,
  category: code.includes('minor') ? 'minor' : 'harass',
  label_key: `reason.sanction.${code}`,
  member_message_key: `sanction.${code}`,
  is_permanent: permanent,
  allowed_actions: allowed,
  suggestion: null,
});

describe('availableActions', () => {
  test('every action has a permission, in the menu order', () => {
    expect(Object.keys(ACTION_PERMISSIONS).sort()).toEqual([...ACTION_ORDER].sort());
  });

  test('only the actions whose permission the admin holds', () => {
    expect(availableActions((key) => key === 'sessions.revoke', active, wideOnline)).toEqual([
      'revoke_sessions',
    ]);
    expect(availableActions((key) => key === 'users.restrict', active, wideOnline)).toEqual([
      'restrict',
      'hide',
    ]);
  });

  test('the live sanctions decide restrict or lift, suspend or lift', () => {
    const restricted = { status: 'restricted', live: [{ id: 'r1', kind: 'restricted' }] };
    const offered = availableActions(ALL, restricted, wideOnline);
    expect(offered).toContain('lift_restriction');
    expect(offered).not.toContain('restrict');
    expect(offered).toContain('suspend');
    expect(offered).not.toContain('lift_suspension');
  });

  test('a banned record takes only an unban (rule 18)', () => {
    const banned = { status: 'banned', live: [{ id: 'b1', kind: 'banned' }] };
    expect(availableActions(ALL, banned, wideOnline)).toEqual(['unban']);
    expect(availableActions(ALL, active, wideOnline)).not.toContain('unban');
  });

  test('resolve duplicate (P-0696): users.merge, a wide screen, never on a banned record', () => {
    const merge = (key: string) => key === 'users.merge';
    expect(availableActions(merge, active, wideOnline)).toEqual(['resolve_duplicate']);
    expect(availableActions(merge, active, { wide: false, online: true })).toEqual([]);
    const banned = { status: 'banned', live: [{ id: 'b1', kind: 'banned' }] };
    expect(availableActions(merge, banned, wideOnline)).toEqual([]);
    expect(APPROVAL_ACTIONS.has('resolve_duplicate')).toBe(true);
  });

  test('below 1024 px only Revoke sessions; offline nothing', () => {
    expect(availableActions(ALL, active, { wide: false, online: true })).toEqual([
      'revoke_sessions',
    ]);
    expect(availableActions(ALL, active, { wide: true, online: false })).toEqual([]);
  });
});

describe('reasonsFor: by the server’s allowed_actions only (rule 15)', () => {
  const reasons = [
    reason('harassment', ['restrict', 'suspend', 'ban']),
    reason('minor', ['ban']),
    reason('permanent_minor', ['ban'], true),
  ];

  test('an under-18 reason is offered in the Ban dialog alone', () => {
    expect(reasonsFor('ban', reasons).map((r) => r.code)).toEqual([
      'harassment',
      'minor',
      'permanent_minor',
    ]);
    for (const action of ['restrict', 'suspend', 'content_clear'] as const) {
      expect(reasonsFor(action, reasons).map((r) => r.code)).toEqual(['harassment']);
    }
  });

  test('the filter reads allowed_actions, not the category', () => {
    // A reason the server allows for a ban only, whatever its category, stays out of Restrict.
    const odd = { ...reason('chargeback', ['ban']), category: 'chargeback' as const };
    expect(reasonsFor('restrict', [odd])).toEqual([]);
    expect(reasonsFor('ban', [odd])).toEqual([odd]);
  });
});

describe('helpers', () => {
  test('a permanent suspension only under a permanent reason; the live row; the day end', () => {
    expect(permanentAllowed(reason('permanent_fraud', ['suspend'], true))).toBe(true);
    expect(permanentAllowed(reason('harassment', ['suspend']))).toBe(false);
    expect(permanentAllowed(undefined)).toBe(false);
    expect(liveOf({ status: 'x', live: [{ id: 's1', kind: 'suspended' }] }, 'suspended')).toEqual({
      id: 's1',
      kind: 'suspended',
    });
    expect(endOfDay('2026-12-31')).toBe('2026-12-31T23:59:59.000Z');
  });
});
