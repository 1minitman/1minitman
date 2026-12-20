import { CONFIG } from './config.test-support';
import { kv } from './storage/kv';
import {
  blocks,
  ob1StateOf,
  readOnlyOf,
  retryDelayMs,
  snooze,
  SNOOZE_KEY,
  snoozed,
  statusLinkOf,
  windowTime,
} from './version-gate';

// OB1's logic (MOD-02-MOB-02, P-0719).

const UPDATE = CONFIG().update;
/** An i18n key, as the config names it. */
const GENERAL_LINE = 'ob1.maintenance.body';
const WINDOW = {
  active: true as const,
  kind: 'maintenance' as const,
  read_only: false,
  message_key: GENERAL_LINE,
  until: null,
  status_page_url: null,
};

afterEach(() => kv.remove(SNOOZE_KEY));

describe('which state (P-0719)', () => {
  test('required, an OS too old, and maintenance block; recommended and read-only do not', () => {
    expect(ob1StateOf(null)).toBeNull();
    expect(ob1StateOf(CONFIG())).toBeNull();
    const required = ob1StateOf(CONFIG({ update: { ...UPDATE, state: 'required' } }));
    expect(required?.kind).toBe('required');
    expect(blocks(required)).toBe(true);
    const os = ob1StateOf(CONFIG({ update: { ...UPDATE, state: 'os_unsupported' } }));
    expect(os?.kind).toBe('os_unsupported');
    expect(blocks(os)).toBe(true);
    const maintenance = ob1StateOf(CONFIG({ maintenance: WINDOW }));
    expect(maintenance?.kind).toBe('maintenance');
    expect(blocks(maintenance)).toBe(true);
    const recommended = ob1StateOf(CONFIG({ update: { ...UPDATE, state: 'recommended' } }));
    expect(recommended?.kind).toBe('recommended');
    expect(blocks(recommended)).toBe(false);
    const readOnly = CONFIG({ maintenance: { ...WINDOW, read_only: true } });
    expect(ob1StateOf(readOnly)).toBeNull();
    expect(readOnlyOf(readOnly)).toEqual({ ...WINDOW, read_only: true });
    expect(readOnlyOf(CONFIG({ maintenance: WINDOW }))).toBeNull();
    // Banner-only kinds never block.
    expect(ob1StateOf(CONFIG({ maintenance: { ...WINDOW, kind: 'offline_banner' } }))).toBeNull();
  });

  test('a required update outranks maintenance', () => {
    const both = CONFIG({ update: { ...UPDATE, state: 'required' }, maintenance: WINDOW });
    expect(ob1StateOf(both)?.kind).toBe('required');
  });
});

describe('"Not now" (P-0719)', () => {
  test('holds for that release until the snooze ends; a newer release is offered again', () => {
    const now = Date.UTC(2026, 11, 20, 12);
    expect(snoozed('0.2.0', now)).toBe(false);
    snooze('0.2.0', 3, now);
    expect(snoozed('0.2.0', now + 3 * 86_400_000 - 1)).toBe(true);
    expect(snoozed('0.2.0', now + 3 * 86_400_000)).toBe(false);
    expect(snoozed('0.3.0', now + 1)).toBe(false);
  });
});

describe('the status page link (P-0719)', () => {
  test('opens only a well-formed https URL; anything else is its host as text', () => {
    expect(statusLinkOf(null)).toBeNull();
    expect(statusLinkOf('https://status.example.test/incidents/1')).toEqual({
      host: 'status.example.test',
      href: 'https://status.example.test/incidents/1',
    });
    expect(statusLinkOf('http://status.example.test')).toEqual({
      host: 'status.example.test',
      href: null,
    });
    expect(statusLinkOf('javascript:alert(1)')).toEqual({
      host: 'javascript:alert(1)',
      href: null,
    });
    expect(statusLinkOf('not a url')).toEqual({ host: 'not a url', href: null });
  });
});

describe('maintenance checks (P-0719)', () => {
  test('back off 2, 4, 8, 16, 32 s, then every 60 s', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 20].map(retryDelayMs)).toEqual([
      2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000,
    ]);
  });

  test('the end of a window reads in the given time zone', () => {
    // The zone's short name depends on the ICU data the runtime ships.
    expect(windowTime('2026-12-20T01:30:00Z', 'Africa/Lagos')).toMatch(/^02:30 (WAT|GMT\+1)$/);
  });
});
