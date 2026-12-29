import { describe, expect, test } from 'bun:test';
import { ADMIN_STREAM_SCOPE_RULES } from './admin-stream-scope-rules';
import { createAdminStreamFilter, type Scope } from './modules/admin-access';
import type { AdminCheck } from './platform/auth/admin';
import { moderationEvents } from './modules/media-moderation';
import { escalationEvents, escalationInScope, type EscalationWritten } from './modules/meetups';
import { reviewCaseInScope } from './modules/review-queue';
import { caseVisible, safetyCaseEvents, SAFETY_CASE_KINDS } from './modules/safety-cases';
import { supportStreamEvents, ticketPermission, ticketVisible } from './modules/support';
import { badgeEvents, BADGE_CASE_KIND } from './modules/verification';
import { requestContext } from './platform/http/middleware';
import { createRouter } from './platform/http/router';
import { createLogger } from './platform/logger';
import {
  createAdminStreamHub,
  createMemoryRelay,
  type AdminAllEventInput,
  type AdminChannelMessage,
} from './platform/realtime';

// P-1236 (TRX-1010; GAP-MOD01-20): a scoped admin's stream carries exactly what their REST reads
// show. Each table runs the module's REST rule for one row (the function its reads use) against the
// stream: the event the module's own publisher builds for that row, decided by MOD-01's filter with
// the rules main.ts wires. Every scope kind, for the admin and another, on rows with and without
// each dimension. A REST rule change moves both sides; a publisher that leaves out a dimension, or a
// rule wired to the wrong events, fails here.

const ME = '0190a5a0-0000-7000-8000-0000000000a1';
const OTHER = '0190a5a0-0000-7000-8000-0000000000a2';
const AT = '2026-12-29T12:00:00.000Z';

/** The grant sets tried: every scope kind, matching and not. */
const GRANTS: Record<string, Scope[]> = {
  none: [],
  global: [{ kind: 'global', value: null }],
  'country NG': [{ kind: 'country', value: 'NG' }],
  'country GH': [{ kind: 'country', value: 'GH' }],
  'city 7': [{ kind: 'city', value: '7' }],
  'city 8': [{ kind: 'city', value: '8' }],
  'queue report': [{ kind: 'queue', value: 'report' }],
  'queue payment_risk': [{ kind: 'queue', value: 'payment_risk' }],
  'queue media': [{ kind: 'queue', value: 'media' }],
  [`queue ${BADGE_CASE_KIND}`]: [{ kind: 'queue', value: BADGE_CASE_KIND }],
  'queue safety_desk': [{ kind: 'queue', value: 'safety_desk' }],
  own: [{ kind: 'own', value: null }],
  'country GH + own': [
    { kind: 'country', value: 'GH' },
    { kind: 'own', value: null },
  ],
};

const allow: AdminCheck = () => Promise.resolve({ allow: true });
const refuse: AdminCheck = () => Promise.resolve({ allow: false, code: 'permission' });

/** MOD-01's filter as main.ts builds it, for an admin holding the permission in `scopes`. */
const filterFor = (scopes: Scope[]) =>
  createAdminStreamFilter({
    ports: { status: allow, permission: scopes.length > 0 ? allow : refuse },
    sessionLive: () => Promise.resolve(true),
    scopesOf: () => Promise.resolve(scopes),
    scopeRules: ADMIN_STREAM_SCOPE_RULES,
  });

/** What a module's publisher sends, captured instead of relayed. */
const capture = () => {
  const sent: AdminAllEventInput[] = [];
  return {
    sent,
    hub: {
      publishToAll: (event: AdminAllEventInput) => {
        sent.push(event);
        return Promise.resolve();
      },
    },
  };
};

const streamed = async (event: AdminAllEventInput, scopes: Scope[]) =>
  filterFor(scopes).canReceive({ adminId: ME, sessionId: 's' }, { ...event, at: AT });

/** Asserts, for every grant set, that the stream's answer for each event equals the REST rule's. */
const parity = async (
  rows: { label: string; events: AdminAllEventInput[]; rest: (scopes: Scope[]) => boolean }[],
) => {
  const mismatches: string[] = [];
  for (const row of rows) {
    expect(row.events.length).toBeGreaterThan(0);
    for (const [grant, scopes] of Object.entries(GRANTS)) {
      const rest = row.rest(scopes);
      for (const event of row.events) {
        if ((await streamed(event, scopes)) !== rest) {
          mismatches.push(`${row.label}, ${event.type}, grant "${grant}": REST ${rest}`);
        }
      }
    }
  }
  expect(mismatches).toEqual([]);
};

const countries = ['NG', null] as const;
const claimants = [null, ME, OTHER] as const;

describe('the admin stream matches the REST reads, row by row (P-1236)', () => {
  test('A14 safety cases: rule 15 (caseVisible), for case.claimed, case.updated and queue.counts', async () => {
    const rows = [];
    for (const kind of SAFETY_CASE_KINDS) {
      for (const country of countries) {
        for (const claimedBy of claimants) {
          const { sent, hub } = capture();
          const events = safetyCaseEvents(hub);
          await events.caseClaimed({ queue: kind, caseIds: [ME], claimedBy, country });
          await events.caseUpdated({
            queue: kind,
            caseIds: [ME],
            status: 'open',
            country,
            claimedBy,
          });
          rows.push({
            label: `case ${kind}/${country}/${claimedBy === ME ? 'mine' : claimedBy ? 'other' : 'unclaimed'}`,
            events: [...sent],
            rest: (scopes: Scope[]) =>
              caseVisible(scopes, { kind, status: 'open', country, claimedBy }, ME),
          });
        }
        // A queue's count names no case: it reaches whoever would see an unclaimed case there.
        const { sent, hub } = capture();
        await safetyCaseEvents(hub).queueCounts({ queue: kind, country });
        rows.push({
          label: `counts ${kind}/${country}`,
          events: [...sent],
          rest: (scopes: Scope[]) =>
            caseVisible(scopes, { kind, status: 'open', country, claimedBy: null }, ME),
        });
      }
    }
    await parity(rows);
  });

  test('media and badge review queues: the review rule (reviewCaseInScope)', async () => {
    const rows = [];
    for (const country of countries) {
      for (const claimedBy of claimants) {
        const media = capture();
        await moderationEvents(media.hub).caseClaimed({
          queue: 'media',
          caseIds: [ME],
          mediaId: ME,
          claimedBy,
          country,
        });
        rows.push({
          label: `media/${country}/${claimedBy}`,
          events: [...media.sent],
          rest: (scopes: Scope[]) =>
            reviewCaseInScope(scopes, { country, queue: 'media', claimedBy }, ME),
        });
        const badge = capture();
        await badgeEvents(badge.hub).caseClaimed({ caseIds: [ME], claimedBy, country });
        rows.push({
          label: `badge/${country}/${claimedBy}`,
          events: [...badge.sent],
          rest: (scopes: Scope[]) =>
            reviewCaseInScope(scopes, { country, queue: BADGE_CASE_KIND, claimedBy }, ME),
        });
      }
      const counts = capture();
      await moderationEvents(counts.hub).queueCounts({ queue: 'media', country });
      await badgeEvents(counts.hub).queueCounts({ country });
      rows.push({
        label: `media counts/${country}`,
        events: [counts.sent[0]!],
        rest: (scopes: Scope[]) =>
          reviewCaseInScope(scopes, { country, queue: 'media', claimedBy: null }, ME),
      });
      rows.push({
        label: `badge counts/${country}`,
        events: [counts.sent[1]!],
        rest: (scopes: Scope[]) =>
          reviewCaseInScope(scopes, { country, queue: BADGE_CASE_KIND, claimedBy: null }, ME),
      });
    }
    await parity(rows);
  });

  test('the support inbox: the inbox rule (ticketVisible), safety tickets under cases.read', async () => {
    const rows = [];
    const silent = { warn: () => {} };
    for (const channel of ['safety', 'web_form', 'in_app']) {
      for (const country of countries) {
        for (const assignedAdminId of claimants) {
          const { sent, hub } = capture();
          const events = supportStreamEvents(hub, silent);
          const ticket = { id: ME, channel, country, assignedAdminId };
          await events.messageNew(ticket, OTHER, 'note');
          await events.ticketAssigned(ticket, assignedAdminId);
          await events.queueChanged(ticket);
          expect(sent.every((e) => e.permission === ticketPermission(channel))).toBe(true);
          rows.push({
            label: `ticket ${channel}/${country}/${assignedAdminId}`,
            events: [...sent],
            // The admin's grants of the ticket's permission; the other permission's are not read.
            rest: (scopes: Scope[]) =>
              ticketVisible(scopes, scopes, { channel, country, assignedAdminId }, ME),
          });
        }
      }
    }
    await parity(rows);
  });

  test('A15 escalations: escalationInScope (country, city, the desk queue, assignee)', async () => {
    const rows = [];
    for (const country of countries) {
      for (const city of ['7', null] as const) {
        for (const assignedAdminId of claimants) {
          const { sent, hub } = capture();
          const written = {
            row: { id: ME } as EscalationWritten['row'],
            country,
            city,
            assignedAdminId,
          };
          await escalationEvents(hub).created(written);
          await escalationEvents(hub).updated(written);
          rows.push({
            label: `escalation ${country}/${city}/${assignedAdminId}`,
            events: [...sent],
            rest: (scopes: Scope[]) =>
              escalationInScope(scopes, { country, city, assignedAdminId }, ME),
          });
        }
      }
    }
    await parity(rows);
  });

  test('every rule a publisher names is wired, and nothing else is', () => {
    expect(Object.keys(ADMIN_STREAM_SCOPE_RULES).sort()).toEqual([
      'cases',
      'escalations',
      'review',
      'tickets',
    ]);
  });
});

describe('through the hub: two country-scoped streams and a global one (P-1236)', () => {
  const logger = createLogger('error');
  const grants: Record<string, Scope[]> = {
    'adm-ng': [{ kind: 'country', value: 'NG' }],
    'adm-gh': [{ kind: 'country', value: 'GH' }],
    'adm-global': [{ kind: 'global', value: null }],
  };

  const setup = () => {
    const hub = createAdminStreamHub({
      relay: createMemoryRelay(logger),
      filter: createAdminStreamFilter({
        ports: { status: allow, permission: allow },
        sessionLive: () => Promise.resolve(true),
        scopesOf: (adminId) => Promise.resolve(grants[adminId] ?? []),
        scopeRules: ADMIN_STREAM_SCOPE_RULES,
      }),
      logger,
      now: () => new Date(AT),
    });
    const app = createRouter();
    app.use('*', requestContext(logger));
    app.get('/stream/:admin', (c) =>
      hub.stream(c, { adminId: c.req.param('admin'), sessionId: `as-${c.req.param('admin')}` }),
    );
    return { hub, app };
  };

  /** The event types a stream received within `ms`. */
  const received = async (res: Response, ms: number) => {
    const body = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const chunk = await Promise.race([
        body.read(),
        Bun.sleep(Math.max(1, deadline - Date.now())).then(() => null),
      ]);
      if (!chunk || chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    await body.cancel();
    return [...text.matchAll(/^data: (.+)$/gm)].map(
      (m) => (JSON.parse(m[1]!) as { data: AdminChannelMessage['data'] }).data,
    );
  };

  test('a case updated in Nigeria reaches the Nigeria reviewer and the global one, never Ghana', async () => {
    const { hub, app } = setup();
    const [ng, gh, all] = await Promise.all(
      ['adm-ng', 'adm-gh', 'adm-global'].map((admin) => app.request(`/stream/${admin}`)),
    );
    await safetyCaseEvents(hub).caseUpdated({
      queue: 'report',
      caseIds: [ME],
      status: 'decided',
      country: 'NG',
      claimedBy: null,
    });
    const [onNg, onGh, onAll] = await Promise.all([ng, gh, all].map((r) => received(r!, 300)));
    const decided = { queue: 'report', case_ids: [ME], status: 'decided' };
    expect(onNg).toEqual([decided]);
    expect(onAll).toEqual([decided]);
    expect(onGh).toEqual([]);
  });
});
