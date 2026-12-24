import { eventEntry, isEventName, type EventIn, type EventName } from '@1minitman/contracts';
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  clampOccurredAt,
  dropCounts,
  oldestKept,
  screenEvents,
  type CatalogueLookup,
} from './events';

const NOW = new Date('2026-12-10T12:00:00.000Z');
let n = 0;
const event = (name: string, extra: Partial<EventIn> = {}): EventIn => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  name,
  occurred_at: '2026-12-10T11:59:00.000Z',
  ...extra,
});

describe('screening a batch (rules 4 to 8)', () => {
  test('rule 4: a registered member-app event is kept with its screen code from the catalogue', () => {
    const { kept, dropped } = screenEvents([event('d1.reaction.like', { session_id: null })], NOW);
    expect(dropped).toEqual([]);
    expect(kept).toEqual([
      {
        id: expect.any(String),
        name: 'd1.reaction.like',
        screenCode: 'd1',
        occurredAt: new Date('2026-12-10T11:59:00.000Z'),
        sessionId: null,
        properties: {},
      },
    ]);
  });

  test('an unknown name is dropped, never refused', () => {
    expect(screenEvents([event('d1.reaction.love')], NOW).dropped).toEqual(['unknown_name']);
  });

  test('website, counted and server names are refused to a client', () => {
    const names = ['page_view', 'store_redirect', 'trial.refused_duplicate'];
    expect(
      screenEvents(
        names.map((name) => event(name)),
        NOW,
      ).dropped,
    ).toEqual(['not_client_event', 'not_client_event', 'not_client_event']);
  });

  test('an id twice in one batch is stored once', () => {
    const first = event('d8.view');
    const { kept, dropped } = screenEvents([first, { ...first }], NOW);
    expect(kept).toHaveLength(1);
    expect(dropped).toEqual(['duplicate']);
  });

  test('unknown property keys are removed (rule 6)', () => {
    const { kept } = screenEvents([event('d9.message.send', { properties: { body: 'hi' } })], NOW);
    expect(kept[0]?.properties).toEqual({});
  });

  test('a property that breaks its schema drops the event (rule 6)', () => {
    const real = eventEntry('d1.reaction.like');
    const withSchema: CatalogueLookup = {
      isEventName,
      eventEntry: (name: EventName) =>
        name === 'd1.reaction.like'
          ? { ...real, properties: z.strictObject({ tab: z.string().max(8) }) }
          : eventEntry(name),
    };
    const ok = event('d1.reaction.like', { properties: { tab: 'deck', extra: 1 } });
    const long = event('d1.reaction.like', { properties: { tab: 'x'.repeat(9) } });
    const { kept, dropped } = screenEvents([ok, long], NOW, withSchema);
    expect(kept.map((e) => e.properties)).toEqual([{ tab: 'deck' }]);
    expect(dropped).toEqual(['invalid_properties']);
  });
});

describe('the client time (rule 7)', () => {
  test('a time in range is kept', () => {
    expect(clampOccurredAt('2026-01-10T12:00:00.000Z', NOW)).toEqual(
      new Date('2026-01-10T12:00:00.000Z'),
    );
  });

  test('a future time or one older than 13 months becomes the request time', () => {
    expect(clampOccurredAt('2026-12-10T12:00:01.000Z', NOW)).toEqual(NOW);
    expect(oldestKept(NOW)).toEqual(new Date('2025-11-10T12:00:00.000Z'));
    expect(clampOccurredAt('2025-11-10T11:59:59.000Z', NOW)).toEqual(NOW);
    expect(clampOccurredAt('2025-11-10T12:00:00.000Z', NOW)).toEqual(oldestKept(NOW));
  });
});

test('drop counts per reason', () => {
  expect(dropCounts(['duplicate', 'unknown_name', 'duplicate'])).toEqual({
    duplicate: 2,
    unknown_name: 1,
  });
});
