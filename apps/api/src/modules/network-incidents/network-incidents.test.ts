import { describe, expect, test } from 'bun:test';
import { INCIDENT_STATUSES } from '@1minitman/contracts';
import { OPEN_INCIDENT_STATUSES as MOD01_OPEN } from '../admin-access/infrastructure/admin-management-executors';
import {
  breachClock,
  incidentLinkView,
  isOpenIncident,
  OPEN_INCIDENT_STATUSES,
  statusMayMove,
} from './index';

// MOD-17-API-05 (P-0656): the register's rules without a database.

describe('incident rules', () => {
  test("rule 15: one open set, and MOD-01's early-unlock check reads the same one", () => {
    expect([...OPEN_INCIDENT_STATUSES]).toEqual(['open', 'contained']);
    expect(MOD01_OPEN).toBe(OPEN_INCIDENT_STATUSES);
    expect(INCIDENT_STATUSES.filter(isOpenIncident)).toEqual(['open', 'contained']);
  });

  test('rule 13: a status moves forward or stays, never back', () => {
    for (const [i, from] of INCIDENT_STATUSES.entries()) {
      for (const [j, to] of INCIDENT_STATUSES.entries()) {
        expect(statusMayMove(from, to)).toBe(j >= i);
      }
    }
  });

  test('rule 12: the clock is only for a data_breach, 72 h from aware_at, stopped by the notice', () => {
    const aware = '2026-12-01T00:00:00.000Z';
    const deadline = '2026-12-04T00:00:00.000Z';
    const base = { category: 'data_breach', aware_at: aware, regulator_notified_at: null };
    expect(breachClock({ ...base, category: 'scraping' }, new Date(deadline))).toBeNull();
    expect(breachClock(base, new Date('2026-12-03T23:59:59.000Z'))).toEqual({
      deadline,
      notified_at: null,
      overdue: false,
    });
    expect(breachClock(base, new Date('2026-12-04T00:00:01.000Z'))?.overdue).toBe(true);
    const onTime = { ...base, regulator_notified_at: '2026-12-03T12:00:00.000Z' };
    expect(breachClock(onTime, new Date('2026-12-20T00:00:00.000Z'))?.overdue).toBe(false);
    // The boundary: exactly 72 hours is on time, one second past is late, notified or not.
    expect(breachClock(base, new Date(deadline))?.overdue).toBe(false);
    const atDeadline = { ...base, regulator_notified_at: deadline };
    expect(breachClock(atDeadline, new Date('2026-12-20T00:00:00.000Z'))?.overdue).toBe(false);
    const late = { ...base, regulator_notified_at: '2026-12-04T00:00:01.000Z' };
    expect(breachClock(late, new Date('2026-12-20T00:00:00.000Z'))?.overdue).toBe(true);
  });
});

describe('incidentLinkView: stored kinds renamed by own key only (P-1357, TRX-1132)', () => {
  const id = '01a2c9cf-d3b5-7ec6-bf69-9b1e57e2175e';

  test('a link stored as `admin_security_alert` is answered as `security_alert`', () => {
    expect(incidentLinkView({ type: 'admin_security_alert', id })).toEqual({
      kind: 'security_alert',
      id,
    });
    expect(incidentLinkView({ kind: 'admin_security_alert', id })).toEqual({
      kind: 'security_alert',
      id,
    });
  });

  test('an inherited property name is kept as written, never resolved to a function', () => {
    for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      const answered = incidentLinkView({ kind: name, id }) as { kind: unknown };
      expect(answered.kind).toBe(name);
      expect(typeof answered.kind).toBe('string');
    }
  });

  test('other kinds pass through unchanged', () => {
    expect(incidentLinkView({ kind: 'detection', id })).toEqual({ kind: 'detection', id });
    expect(incidentLinkView({ type: 'admin_user_role', id })).toEqual({
      kind: 'admin_user_role',
      id,
    });
  });
});
