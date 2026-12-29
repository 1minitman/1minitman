import { describe, expect, test } from 'bun:test';
import {
  ADMIN_ALL_CHANNEL,
  adminChannel,
  escalationCreatedMessage,
  adminEventsFromEnv,
  approvalDecidedMessage,
  createAdminEvents,
  type AdminEventRedis,
  detectionAlertMessage,
  supportQueueCountsMessage,
} from './admin-events';

// GAP-MOD01-30: the worker's admin stream event must be the message the API's hub publishes, or
// the hub drops it as malformed. `AdminChannelMessageSchema` (apps/api/src/platform/realtime/
// sse-hub.ts) is a strict object of exactly type, data, permission and at.

const AT = new Date('2026-12-11T10:15:00.000Z');
const ID = '0b8f3a52-6f0e-4c1e-9a77-2f1b8c9d0e11';
const ADMIN = '5d1c2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';

describe('approvalDecidedMessage', () => {
  test("the hub's message for a decided request, pinned", () => {
    expect(JSON.parse(approvalDecidedMessage(ID, 'expired', AT))).toEqual({
      type: 'approval.decided',
      data: { approval_id: ID, status: 'expired' },
      permission: null,
      at: '2026-12-11T10:15:00.000Z',
    });
  });

  test("on the admin's own channel, as `publishToAdmin` sends it", () => {
    expect(adminChannel(ADMIN)).toBe(`ch:admin:${ADMIN}`);
  });
});

describe('createAdminEvents', () => {
  const redis = (publish: AdminEventRedis['publish']) => {
    let closed = false;
    return {
      client: { publish, close: () => (closed = true) } satisfies AdminEventRedis,
      closed: () => closed,
    };
  };

  test('publishes one message on the admin channel and closes the client', async () => {
    const sent: [string, string][] = [];
    const fake = redis((channel, message) => {
      sent.push([channel, message]);
      return Promise.resolve(1);
    });
    const events = createAdminEvents(fake.client, { now: () => AT });
    await events.approvalDecided(ADMIN, ID, 'expired');
    expect(sent).toEqual([[adminChannel(ADMIN), approvalDecidedMessage(ID, 'expired', AT)]]);
    events.close();
    expect(fake.closed()).toBe(true);
  });

  test('a publish that hangs fails after the timeout instead of holding the run', async () => {
    const fake = redis(() => new Promise(() => {}));
    const events = createAdminEvents(fake.client, { timeoutMs: 20 });
    await expect(events.approvalDecided(ADMIN, ID, 'expired')).rejects.toThrow(
      /timed out after 20 ms/,
    );
  });
});

describe('supportQueueCountsMessage (P-1202)', () => {
  test("the API's support queue.counts for a website ticket, pinned: no country, the ticket's permission", () => {
    expect(JSON.parse(supportQueueCountsMessage('web_form', AT))).toEqual({
      type: 'queue.counts',
      data: { queue: 'support' },
      permission: 'support.tickets',
      scope: { rule: 'tickets' },
      at: '2026-12-11T10:15:00.000Z',
    });
    expect(
      (JSON.parse(supportQueueCountsMessage('safety', AT)) as { permission: string }).permission,
    ).toBe('cases.read');
  });

  test('sent on the all-admin channel', async () => {
    const sent: [string, string][] = [];
    const events = createAdminEvents(
      {
        publish: (channel, message) => (sent.push([channel, message]), Promise.resolve(1)),
        close: () => {},
      },
      { now: () => AT },
    );
    await events.supportQueueChanged('safety');
    expect(sent).toEqual([[ADMIN_ALL_CHANNEL, supportQueueCountsMessage('safety', AT)]]);
  });
});

describe('adminEventsFromEnv', () => {
  test('null without REDIS_URL, so a local worker sends no event', () => {
    let connected = 0;
    const connect = () => {
      connected += 1;
      return { publish: () => Promise.resolve(1), close: () => {} };
    };
    expect(adminEventsFromEnv({}, connect)).toBeNull();
    expect(adminEventsFromEnv({ REDIS_URL: '  ' }, connect)).toBeNull();
    expect(connected).toBe(0);
  });

  test('connects to REDIS_URL when set', () => {
    const urls: string[] = [];
    const events = adminEventsFromEnv({ REDIS_URL: 'redis://localhost:6379' }, (url) => {
      urls.push(url);
      return { publish: () => Promise.resolve(1), close: () => {} };
    });
    expect(events).not.toBeNull();
    expect(urls).toEqual(['redis://localhost:6379']);
  });
});

describe('escalation.created (MOD-13-API-09, P-0587)', () => {
  const row = {
    id: ID,
    public_ref: 'SE-7',
    user_id: ADMIN,
    kind: 'missed_checkin',
    status: 'open',
    meetup_id: null,
    checkin_id: null,
    report_id: null,
    assigned_admin_id: null,
    contacts_notified_at: null,
    acknowledged_at: null,
    resolved_at: null,
    outcome: null,
    created_at: AT.toISOString(),
    member: { nickname: 'Ada', city: 'Lagos' },
    meetup: null,
    checkin: null,
    contacts: { active: 0, notified_at: null },
  };

  test('the hub’s all-admin message: the row, safety.escalations, its scope (P-1236), at', () => {
    expect(JSON.parse(escalationCreatedMessage(row, 'NG', '7', AT))).toEqual({
      type: 'escalation.created',
      data: row,
      permission: 'safety.escalations',
      scope: { rule: 'escalations', country: 'NG', city: '7' },
      at: AT.toISOString(),
    });
    expect(
      (JSON.parse(escalationCreatedMessage(row, null, null, AT)) as { scope: unknown }).scope,
    ).toEqual({ rule: 'escalations' });
    const assigned = { ...row, assigned_admin_id: 'adm-3' };
    expect(
      (JSON.parse(escalationCreatedMessage(assigned, 'NG', null, AT)) as { scope: unknown }).scope,
    ).toEqual({ rule: 'escalations', country: 'NG', owner: 'adm-3' });
  });

  test('published on ch:admin:all, every API instance relays it to the desk', async () => {
    const sent: [string, string][] = [];
    const events = createAdminEvents(
      {
        publish: (channel, message) => {
          sent.push([channel, message]);
          return Promise.resolve(1);
        },
        close: () => {},
      },
      { now: () => AT },
    );
    await events.escalationCreated(row, 'NG', '7');
    expect(sent).toEqual([[ADMIN_ALL_CHANNEL, escalationCreatedMessage(row, 'NG', '7', AT)]]);
    expect(ADMIN_ALL_CHANNEL).toBe('ch:admin:all');
  });
});

describe('security.alert for a new detection (MOD-17-WRK-02a, P-0846)', () => {
  test("MOD-01's alert shape on ch:admin:all for network.respond: the detection's id and rule, no admin, never its subject", async () => {
    const sent: [string, string][] = [];
    const events = createAdminEvents(
      {
        publish: (channel, message) => {
          sent.push([channel, message]);
          return Promise.resolve(1);
        },
        close: () => {},
      },
      { now: () => AT },
    );
    const id = '01900000-0000-7000-8000-000000000001';
    await events.detectionRaised(id, 'credential_stuffing');
    expect(sent).toEqual([
      [ADMIN_ALL_CHANNEL, detectionAlertMessage(id, 'credential_stuffing', AT)],
    ]);
    expect(JSON.parse(sent[0]![1])).toEqual({
      type: 'security.alert',
      data: { id, rule: 'credential_stuffing', admin_id: null },
      permission: 'network.respond',
      at: AT.toISOString(),
    });
  });
});
