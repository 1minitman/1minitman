import { describe, expect, test } from 'bun:test';
import type { Scope } from '../admin-access';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import {
  caseScopeCoversTicket,
  caseScopesCoverSql,
  isSafetyChannelSql,
  SAFETY_TICKET_PERMISSION,
  safetyTicketVisible,
  ticketPermission,
  ticketVisible,
} from './index';

// P-0641 (rule 10, TRX-425; GAP-MOD14-53, -54): who sees a ticket in the staff inbox, as a pure
// rule, and the shape of its SQL twin. What the SQL selects is the integration tests'.

const GLOBAL: Scope = { kind: 'global', value: null };
const NG: Scope = { kind: 'country', value: 'NG' };

describe('safety ticket visibility', () => {
  test('the permission is the trust-and-safety case permission', () => {
    expect(SAFETY_TICKET_PERMISSION).toBe('cases.read');
  });

  test('every channel but safety is visible whatever cases.read is held in', () => {
    for (const channel of ['in_app_chat', 'email', 'web_form', 'feedback']) {
      expect(safetyTicketVisible([], { channel, country: null })).toBe(true);
      expect(safetyTicketVisible([], { channel, country: 'NG' })).toBe(true);
    }
  });

  test('a safety ticket: hidden without cases.read; global sees every one', () => {
    expect(safetyTicketVisible([], { channel: 'safety', country: null })).toBe(false);
    expect(safetyTicketVisible([], { channel: 'safety', country: 'NG' })).toBe(false);
    expect(safetyTicketVisible([GLOBAL], { channel: 'safety', country: null })).toBe(true);
    expect(safetyTicketVisible([GLOBAL], { channel: 'safety', country: 'GH' })).toBe(true);
  });

  test('a country grant covers its own members only; a contact’s safety ticket is global-only', () => {
    expect(safetyTicketVisible([NG], { channel: 'safety', country: 'NG' })).toBe(true);
    expect(safetyTicketVisible([NG], { channel: 'safety', country: 'GH' })).toBe(false);
    expect(safetyTicketVisible([NG], { channel: 'safety', country: null })).toBe(false);
    expect(caseScopeCoversTicket({ kind: 'country', value: null }, null)).toBe(false);
  });

  test('city, queue and own grants of cases.read cover no ticket (held out of scope = not held)', () => {
    const others: Scope[] = [
      { kind: 'city', value: 'Lagos' },
      { kind: 'queue', value: 'safety_escalation' },
      { kind: 'own', value: null },
    ];
    for (const scope of others) {
      expect(caseScopeCoversTicket(scope, 'NG')).toBe(false);
      expect(safetyTicketVisible([scope], { channel: 'safety', country: null })).toBe(false);
    }
    expect(safetyTicketVisible([...others, NG], { channel: 'safety', country: 'NG' })).toBe(true);
  });

  const ADMIN = '00000000-0000-7000-8000-0000000000a1';
  const target = (
    channel: string,
    country: string | null,
    assignedAdminId: string | null = null,
  ) => ({
    channel,
    country,
    assignedAdminId,
  });

  test('the inbox: trust and safety alone sees covered safety tickets only; support alone none', () => {
    // cases.read only (a trust-and-safety lead): safety tickets it covers, no other ticket.
    expect(ticketVisible([], [GLOBAL], target('safety', null), ADMIN)).toBe(true);
    expect(ticketVisible([], [GLOBAL], target('web_form', null), ADMIN)).toBe(false);
    expect(ticketVisible([], [NG], target('safety', 'NG'), ADMIN)).toBe(true);
    expect(ticketVisible([], [NG], target('in_app_chat', 'NG'), ADMIN)).toBe(false);
    // support.tickets only: every other ticket in scope, no safety ticket.
    expect(ticketVisible([GLOBAL], [], target('web_form', null), ADMIN)).toBe(true);
    expect(ticketVisible([GLOBAL], [], target('safety', null), ADMIN)).toBe(false);
    expect(ticketVisible([NG], [], target('in_app_chat', 'GH'), ADMIN)).toBe(false);
    expect(
      ticketVisible([{ kind: 'own', value: null }], [], target('email', null, ADMIN), ADMIN),
    ).toBe(true);
    // Both: everything each covers; a safety ticket by cases.read alone.
    expect(ticketVisible([NG], [GLOBAL], target('safety', null), ADMIN)).toBe(true);
    expect(ticketVisible([NG], [GLOBAL], target('web_form', null), ADMIN)).toBe(false);
    // Neither: nothing.
    expect(ticketVisible([], [], target('safety', null), ADMIN)).toBe(false);
    expect(ticketVisible([], [], target('web_form', null), ADMIN)).toBe(false);
  });

  test('an action is audited under the permission its ticket needs', () => {
    expect(ticketPermission('safety')).toBe('cases.read');
    expect(ticketPermission('web_form')).toBe('support.tickets');
  });

  test('the SQL twin: no scope is false, global is true, a country compares the column given', () => {
    const text = (fragment: ReturnType<typeof sql>) => new PgDialect().sqlToQuery(fragment);
    expect(text(caseScopesCoverSql([], sql`u.country`)).sql).toBe('false');
    expect(text(caseScopesCoverSql([{ kind: 'city', value: 'Lagos' }], sql`u.country`)).sql).toBe(
      'false',
    );
    expect(text(caseScopesCoverSql([NG, GLOBAL], sql`u.country`)).sql).toBe('true');
    const country = text(caseScopesCoverSql([NG], sql`u.country`));
    expect(country.sql).toContain('u.country = $1');
    expect(country.params).toEqual(['NG']);
    const safety = text(isSafetyChannelSql(sql`st.channel`));
    expect(safety.sql).toBe('(st.channel::text = $1)');
    expect(safety.params).toEqual(['safety']);
  });
});
