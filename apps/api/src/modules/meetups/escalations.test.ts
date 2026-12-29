import { describe, expect, test } from 'bun:test';
import type { Logger } from '../../platform/logger';
import type { EscalationsStore, EscalationWritten } from './application/escalation-ports';
import { createEscalations } from './application/escalations';
import { decodeQueueCursor, encodeQueueCursor, statusAfterStep } from './domain/escalations';

// A15 (MOD-13-API-09, P-0587) without a database: the queue cursor, the status a step moves to,
// and the service's events (after the write; a failed event is logged by id, never undoes it).

const ROW = { id: '0190a5a0-0000-7000-8000-000000000001' } as EscalationWritten['row'];
const written: EscalationWritten = { row: ROW, country: 'NG', city: null, assignedAdminId: null };

const recording = () => {
  const lines: { message: string; fields?: Record<string, unknown> }[] = [];
  const make = (): Logger => ({
    debug: () => {},
    info: () => {},
    warn: (message, fields) => lines.push({ message, fields }),
    error: (message, fields) => lines.push({ message, fields }),
    child: () => make(),
  });
  return { logger: make(), lines };
};

const store = (over: Partial<EscalationsStore> = {}): EscalationsStore => ({
  queue: () => Promise.resolve({ items: [], next_cursor: null }),
  detail: () => Promise.reject(new Error('unused')),
  acknowledge: () => Promise.resolve(written),
  step: () => Promise.resolve(written),
  assign: () => Promise.resolve(written),
  raised: () => Promise.resolve(written),
  reveal: (_a, _i, input) => Promise.resolve({ kind: input.kind, phone: null, coarse_area: null }),
  ...over,
});

describe('A15 without a database', () => {
  test('the queue cursor round-trips, and a foreign or broken one is refused as validation', () => {
    const key = { closed: 0, urgent: 1, createdAt: '2026-12-15T10:00:00.123456Z', id: ROW.id };
    expect(decodeQueueCursor(encodeQueueCursor(key))).toEqual(key);
    const foreign = Buffer.from(
      JSON.stringify({ l: 'venues', v: [0, 1, key.createdAt, key.id] }),
    ).toString('base64url');
    for (const bad of [
      foreign,
      'not-a-cursor',
      Buffer.from('{"l":"escalations","v":[2,0,"x","y"]}').toString('base64url'),
    ]) {
      expect(() => decodeQueueCursor(bad)).toThrow();
      try {
        decodeQueueCursor(bad);
      } catch (error) {
        expect((error as { code?: string }).code).toBe('validation');
      }
    }
  });

  test('a step moves the status, except a note', () => {
    expect(
      ['note', 'contacted_member', 'contacted_authorities', 'resolved', 'false_alarm'].map(
        statusAfterStep,
      ),
    ).toEqual([null, 'contacted_member', 'contacted_authorities', 'resolved', 'false_alarm']);
  });

  test('rule 28: a revealed coarse area never reaches a log line at any level, even when the events fail', async () => {
    const lines: string[] = [];
    const record =
      () =>
      (message: string, fields?: Record<string, unknown>): void => {
        lines.push(JSON.stringify({ message, fields }));
      };
    const make = (): Logger => ({
      debug: record(),
      info: record(),
      warn: record(),
      error: record(),
      child: () => make(),
    });
    const area = { latitude: 6.43, longitude: 3.42 };
    const desk = createEscalations({
      store: store({
        reveal: (_a, _i, input) =>
          Promise.resolve({ kind: input.kind, phone: null, coarse_area: area }),
      }),
      events: {
        created: () => Promise.reject(new TypeError('hub')),
        updated: () => Promise.reject(new TypeError('hub')),
      },
      logger: make(),
    });
    const actor = { context: {} as never, adminId: 'a', scopes: [] };
    const revealed = await desk.reveal(actor, ROW.id, {
      kind: 'coarse_area',
      reason: 'checking',
    } as never);
    expect(revealed).toMatchObject({ coarse_area: area });
    await desk.acknowledge(actor, ROW.id, { reason: 'calling now' });
    const logged = lines.join('\n');
    for (const value of ['6.43', '3.42', 'latitude', 'longitude']) {
      expect({ value, logged: logged.includes(value) }).toEqual({ value, logged: false });
    }
  });

  test('each write announces escalation.updated after it; a failed event is logged by id and the write stands', async () => {
    const sent: string[] = [];
    const { logger, lines } = recording();
    const desk = createEscalations({
      store: store(),
      events: {
        created: () => Promise.resolve(),
        updated: (w) => {
          sent.push(w.row.id);
          return sent.length === 2 ? Promise.reject(new TypeError('hub')) : Promise.resolve();
        },
      },
      logger,
    });
    const actor = { context: {} as never, adminId: 'a', scopes: [] };
    expect(await desk.acknowledge(actor, ROW.id, { reason: 'calling now' })).toBe(ROW);
    expect(await desk.assign(actor, ROW.id, 'b')).toBe(ROW);
    expect(await desk.step(actor, ROW.id, { kind: 'note', note: 'x', reason: 'calling now' })).toBe(
      ROW,
    );
    expect(sent).toEqual([ROW.id, ROW.id, ROW.id]);
    expect(lines).toEqual([
      {
        message: 'escalation.updated not published',
        fields: { escalation_id: ROW.id, error: 'TypeError' },
      },
    ]);
  });

  test('announceRaised: escalation.created for a found escalation, nothing for none; a failure is logged, never thrown', async () => {
    const created: string[] = [];
    const { logger, lines } = recording();
    const events = {
      created: (w: EscalationWritten) => {
        created.push(w.row.id);
        return Promise.resolve();
      },
      updated: () => Promise.resolve(),
    };
    await createEscalations({ store: store(), events, logger }).announceRaised(ROW.id);
    await createEscalations({
      store: store({ raised: () => Promise.resolve(null) }),
      events,
      logger,
    }).announceRaised('x');
    await createEscalations({
      store: store({ raised: () => Promise.reject(new RangeError('db')) }),
      events,
      logger,
    }).announceRaised('y');
    expect(created).toEqual([ROW.id]);
    expect(lines).toEqual([
      {
        message: 'escalation.created not announced',
        fields: { escalation_id: 'y', error: 'RangeError' },
      },
    ]);
  });
});
