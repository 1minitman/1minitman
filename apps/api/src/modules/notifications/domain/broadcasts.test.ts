import { describe, expect, test } from 'bun:test';
import {
  BadBroadcastCursorError,
  broadcastProblem,
  decodeBroadcastCursor,
  encodeBroadcastCursor,
  estimateIsFresh,
  isCancellable,
  type BroadcastSource,
} from './broadcasts';

// MOD-11-API-05a: rule 17 (GAP-MOD11-30), the estimate's freshness (GAP-MOD11-33), the final
// states (GAP-MOD11-34) and the list cursor.

const news = { key: 'news', is_transactional: false };
const account = { key: 'account', is_transactional: true };
const push = { en: { title: 'Hello', body: 'A synthetic broadcast' } };
const content: BroadcastSource = {
  category_key: 'news',
  channels: ['push'],
  template_code: null,
  content: { push },
};
const templated: BroadcastSource = {
  category_key: 'account',
  channels: ['push', 'email'],
  template_code: 'N12',
  content: null,
};
const n12 = { category_key: 'account', channels: ['push', 'email', 'in_app'], is_active: true };
const pathOf = (...args: Parameters<typeof broadcastProblem>) => broadcastProblem(...args)?.path;

describe('rule 17 and the source rule', () => {
  test('content in a non-transactional category, and a fitting template, hold', () => {
    expect(broadcastProblem(content, news, null)).toBeNull();
    expect(broadcastProblem(templated, account, n12)).toBeNull();
  });

  test('the category exists and is never security', () => {
    expect(pathOf(content, null, null)).toBe('category_key');
    expect(
      broadcastProblem(
        { ...templated, category_key: 'security' },
        { key: 'security', is_transactional: true },
        n12,
      ),
    ).toEqual({ path: 'category_key', message: 'Security messages are never broadcast' });
  });

  test('a template or content, never both or neither', () => {
    expect(pathOf({ ...content, template_code: 'N12' }, news, n12)).toBe('content');
    expect(pathOf({ ...content, content: null }, news, null)).toBe('content');
  });

  test('a transactional category takes a template only', () => {
    expect(pathOf({ ...content, category_key: 'account' }, account, null)).toBe('content');
  });

  test('content covers exactly the chosen channels', () => {
    expect(pathOf({ ...content, channels: ['push', 'email'] }, news, null)).toBe('content');
    expect(pathOf({ ...content, channels: ['in_app'] }, news, null)).toBe('content');
  });

  test('the template exists, is active, is of the category and offers every channel', () => {
    expect(pathOf(templated, account, null)).toBe('template_code');
    expect(broadcastProblem(templated, account, { ...n12, is_active: false })?.message).toBe(
      'The template is inactive',
    );
    expect(broadcastProblem(templated, account, { ...n12, category_key: 'likes' })?.message).toBe(
      'The template belongs to another category',
    );
    expect(broadcastProblem(templated, account, { ...n12, channels: ['push'] })).toEqual({
      path: 'channels',
      message: 'The template is not sent on: email',
    });
  });
});

describe('estimate freshness (GAP-MOD11-33, 15 minutes)', () => {
  const now = new Date('2026-12-10T12:00:00.000Z');
  test('fresh under 15 minutes; stale at 15, missing or from the future', () => {
    expect(estimateIsFresh('2026-12-10T11:45:00.001Z', now)).toBe(true);
    expect(estimateIsFresh('2026-12-10T12:00:00.000Z', now)).toBe(true);
    expect(estimateIsFresh('2026-12-10T11:45:00.000Z', now)).toBe(false);
    expect(estimateIsFresh(null, now)).toBe(false);
    expect(estimateIsFresh(undefined, now)).toBe(false);
    expect(estimateIsFresh('2026-12-10T12:00:01.000Z', now)).toBe(false);
  });
});

describe('final states (GAP-MOD11-34)', () => {
  test('sent and cancelled are final; the others may be cancelled', () => {
    for (const status of ['draft', 'pending_approval', 'scheduled', 'sending']) {
      expect(isCancellable(status)).toBe(true);
    }
    for (const status of ['sent', 'cancelled', 'live']) expect(isCancellable(status)).toBe(false);
  });
});

describe('the list cursor', () => {
  test('round-trips an id; anything else is refused', () => {
    const id = '01a25f1b-0c46-71e3-9ada-66664fc4d381';
    expect(decodeBroadcastCursor(encodeBroadcastCursor(id))).toBe(id);
    const other = Buffer.from(JSON.stringify({ l: 'templates', v: [id] })).toString('base64url');
    const badId = Buffer.from(JSON.stringify({ l: 'broadcasts', v: ['N12'] })).toString(
      'base64url',
    );
    for (const cursor of [other, badId, 'bm90LWEtY3Vyc29y', '%%%']) {
      expect(() => decodeBroadcastCursor(cursor)).toThrow(BadBroadcastCursorError);
    }
  });
});
