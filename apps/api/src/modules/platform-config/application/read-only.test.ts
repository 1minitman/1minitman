import { describe, expect, test } from 'bun:test';
import type { Logger } from '../../../platform/logger';
import type { MaintenanceWindowRow } from '../domain/bootstrap';
import { createReadOnlyGate, READ_ONLY_CACHE_MS } from './read-only';

// The gate's cache and its failure mode (MOD-02-API-04, TRX-135).
const start = new Date('2026-12-09T12:00:00Z').getTime();
const window: MaintenanceWindowRow = {
  kind: 'maintenance',
  platforms: ['ios'],
  startsAt: new Date(start - 60_000),
  endsAt: new Date(start + 8_000),
  cancelledAt: null,
  readOnly: true,
  messageKey: 'maintenance.default',
  statusPageUrl: null,
};

const setup = (rows: () => Promise<MaintenanceWindowRow[]>) => {
  let clock = start;
  const reads: Date[] = [];
  const warnings: string[] = [];
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: (message) => void warnings.push(message),
    error: () => {},
    child: () => logger,
  };
  const gate = createReadOnlyGate({
    source: {
      maintenanceWindows: (at) => {
        reads.push(at);
        return rows();
      },
    },
    logger,
    now: () => new Date(clock),
  });
  return { gate, reads, warnings, advance: (ms: number) => (clock += ms) };
};

describe('createReadOnlyGate', () => {
  test('reads the windows once per cache period; start and end are decided per request', async () => {
    const { gate, reads, advance } = setup(() => Promise.resolve([window]));
    expect(await gate('ios')).toEqual({ readOnly: true, retryAfterSeconds: 8 });
    expect(await gate('android')).toEqual({ readOnly: false });
    advance(4_000);
    expect(await gate('ios')).toEqual({ readOnly: true, retryAfterSeconds: 4 });
    expect(reads).toHaveLength(1);
    advance(READ_ONLY_CACHE_MS - 4_000);
    // Read again after the period; the window has now ended (8 s), though the fake still returns it.
    advance(3_000);
    expect(await gate('ios')).toEqual({ readOnly: false });
    expect(reads).toHaveLength(2);
  });

  test('an unreadable table fails open and is logged; kept windows still apply', async () => {
    let fail = true;
    const { gate, warnings, advance } = setup(() =>
      fail ? Promise.reject(new Error('down')) : Promise.resolve([window]),
    );
    expect(await gate('ios')).toEqual({ readOnly: false });
    expect(warnings).toEqual(['maintenance windows unreadable; read-only mode not checked']);
    fail = false;
    expect((await gate('ios')).readOnly).toBe(true);
    fail = true;
    advance(READ_ONLY_CACHE_MS);
    expect((await gate('ios')).readOnly).toBe(true);
    expect(warnings).toHaveLength(2);
  });

  test('the default clock', async () => {
    const gate = createReadOnlyGate({
      source: { maintenanceWindows: () => Promise.resolve([]) },
      logger: { debug() {}, info() {}, warn() {}, error() {}, child: () => ({}) as Logger },
    });
    expect(await gate(undefined)).toEqual({ readOnly: false });
  });
});
