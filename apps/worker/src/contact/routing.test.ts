import { describe, expect, test } from 'bun:test';
import {
  HELD_RATE_LIMIT,
  MESSAGE_BODY_MAX,
  partMarker,
  planRouting,
  splitMessage,
  type SubmissionRow,
} from './routing';

// Where `contact.route_submissions` sends a website submission (P-0640; TRX-424; plan rules 16, 17;
// coordinator rulings, 16 Dec 2026), and the message split for `support_messages.body`.

const row = (fields: Partial<SubmissionRow>): SubmissionRow => ({
  id: '00000000-0000-7000-8000-000000000001',
  kind: 'support',
  email: 'visitor@example.test',
  topic: null,
  message: 'Hello',
  priority: 'normal',
  routedTo: null,
  ticketId: null,
  ...fields,
});

describe('planRouting', () => {
  test('support: a web_form ticket; every other contact kind, data_request included: nothing', () => {
    expect(planRouting(row({}))).toEqual({ ticket: 'web_form', safetyCase: false });
    for (const kind of ['data_request', 'general', 'press', 'other']) {
      expect([kind, planRouting(row({ kind }))]).toEqual([kind, null]);
    }
  });

  test('safety with an address: a safety ticket, and the case when urgent', () => {
    expect(planRouting(row({ kind: 'safety' }))).toEqual({ ticket: 'safety', safetyCase: false });
    expect(planRouting(row({ kind: 'safety', priority: 'urgent' }))).toEqual({
      ticket: 'safety',
      safetyCase: true,
    });
  });

  test('anonymous safety: the case alone, urgent or not (no ticket can hold it)', () => {
    for (const priority of ['normal', 'urgent'] as const) {
      expect(planRouting(row({ kind: 'safety', email: null, priority }))).toEqual({
        ticket: null,
        safetyCase: true,
      });
    }
  });

  test('held: the case alone, urgent or not; never a ticket, even with an address', () => {
    for (const priority of ['normal', 'urgent'] as const) {
      expect(planRouting(row({ kind: 'safety', routedTo: HELD_RATE_LIMIT, priority }))).toEqual({
        ticket: null,
        safetyCase: true,
      });
    }
  });
});

/** The parts less their `(n/m) ` markers, checking each marker's place and count. */
const unmarked = (parts: string[]) =>
  parts
    .map((part, index) => {
      const marker = partMarker(index + 1, parts.length);
      expect(part.startsWith(marker)).toBe(true);
      return part.slice(marker.length);
    })
    .join('');

describe('splitMessage', () => {
  test('a message that fits is one message, unmarked', () => {
    expect(splitMessage('Hello')).toEqual(['Hello']);
    expect(splitMessage('x'.repeat(MESSAGE_BODY_MAX))).toEqual(['x'.repeat(MESSAGE_BODY_MAX)]);
  });

  test('a longer one: (n/m) parts in order, each within the limit, the markers off give it back', () => {
    const long = 'a'.repeat(MESSAGE_BODY_MAX) + 'b'.repeat(1000);
    const parts = splitMessage(long);
    expect(parts).toHaveLength(2);
    expect(parts[0]!.startsWith('(1/2) a')).toBe(true);
    expect(parts[1]!.startsWith('(2/2) a')).toBe(true);
    for (const part of parts) expect(Array.from(part).length).toBeLessThanOrEqual(MESSAGE_BODY_MAX);
    expect(unmarked(parts)).toBe(long);
    // One character over the limit still splits.
    const over = 'c'.repeat(MESSAGE_BODY_MAX + 1);
    expect(unmarked(splitMessage(over))).toBe(over);
  });

  test('the count settles when a wider marker needs another part', () => {
    // At up to 9 parts a marker is 6 wide (10 left: 10 parts); at 10 or more it is 8 wide (8
    // left: 12 parts).
    const text = 'z'.repeat(91);
    const parts = splitMessage(text, 16);
    expect(parts.length).toBe(12);
    for (const part of parts) expect(Array.from(part).length).toBeLessThanOrEqual(16);
    expect(unmarked(parts)).toBe(text);
  });

  test('counts characters as char_length does: a surrogate pair is one, never split', () => {
    const face = '\u{1F600}';
    const parts = splitMessage(face.repeat(20), 10);
    for (const part of parts) expect(Array.from(part).length).toBeLessThanOrEqual(10);
    expect(unmarked(parts)).toBe(face.repeat(20));
  });
});
