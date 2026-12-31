import { describe, expect, test } from 'bun:test';
import { MEETUPS_SERVER_EVENTS } from '@1minitman/contracts';
import type { Logger } from '../../platform/logger';
import { createMeetupEvents, type MeetupEventsStore } from './application/meetup-events';

// P-1365 (GAP-MOD13-11): the frames go to exactly the audience the store returns, each a valid
// contract frame with ids and a status only; a store or publish failure is logged, never thrown.

const MEETUP = '0190a5a0-0000-7000-8000-000000000001';
const CONTACT = '0190a5a0-0000-7000-8000-000000000002';
const A = '0190a5a0-0000-7000-8000-0000000000aa';
const B = '0190a5a0-0000-7000-8000-0000000000bb';

const harness = (audience: MeetupEventsStore['audience'], failFor: string[] = []) => {
  const sent: { userId: string; type: string; data: Record<string, unknown> }[] = [];
  const warned: unknown[] = [];
  const logger = {
    warn: (...a: unknown[]) => warned.push(a),
    info: () => {},
    error: () => {},
    debug: () => {},
    child: () => logger,
  } as unknown as Logger;
  const events = createMeetupEvents({
    store: { audience },
    publish: (userId, frame) => {
      if (failFor.includes(userId)) return Promise.reject(new Error('redis down'));
      sent.push({ userId, ...frame });
      return Promise.resolve();
    },
    logger,
  });
  return { events, sent, warned };
};

const valid = (frame: { type: string; data: unknown }) =>
  MEETUPS_SERVER_EVENTS[frame.type as keyof typeof MEETUPS_SERVER_EVENTS].safeParse(frame.data)
    .success;

describe('MOD-13 member frames (P-1365)', () => {
  test('meetup.updated: once to each member of the audience, read in the actor’s context', async () => {
    const asked: unknown[] = [];
    const { events, sent } = harness((actorId, meetupId) => {
      asked.push({ actorId, meetupId });
      return Promise.resolve([A, B]);
    });
    await events.meetupUpdated(A, MEETUP, 'cancelled');
    expect(asked).toEqual([{ actorId: A, meetupId: MEETUP }]);
    expect(sent).toEqual([
      { userId: A, type: 'meetup.updated', data: { meetup_id: MEETUP, status: 'cancelled' } },
      { userId: B, type: 'meetup.updated', data: { meetup_id: MEETUP, status: 'cancelled' } },
    ]);
    expect(sent.every(valid)).toBe(true);
  });

  test('an empty audience (a blocked pair’s other member alone) sends nothing', async () => {
    const { events, sent } = harness(() => Promise.resolve([]));
    await events.meetupUpdated(null, MEETUP, 'cancelled');
    expect(sent).toEqual([]);
  });

  test('a failed audience read or publish is logged and never thrown; the others still go', async () => {
    const down = harness(() => Promise.reject(new Error('db down')));
    await down.events.meetupUpdated(A, MEETUP, 'accepted');
    expect(down.sent).toEqual([]);
    expect(down.warned).toHaveLength(1);
    const partial = harness(() => Promise.resolve([A, B]), [A]);
    await partial.events.meetupUpdated(A, MEETUP, 'accepted');
    expect(partial.sent.map((f) => f.userId)).toEqual([B]);
    expect(partial.warned).toHaveLength(1);
    expect(JSON.stringify(partial.warned)).not.toContain(A);
  });

  test('trusted_contact.updated: to the member only, the contact id and status', async () => {
    const { events, sent } = harness(() => Promise.reject(new Error('never read')));
    await events.trustedContactUpdated(A, CONTACT, 'removed');
    expect(sent).toEqual([
      { userId: A, type: 'trusted_contact.updated', data: { id: CONTACT, status: 'removed' } },
    ]);
    expect(sent.every(valid)).toBe(true);
  });
});
