import { describe, expect, test } from 'bun:test';
import { createLiveSettings, fixedLiveSettings } from './live-settings';

const SPECS = {
  'realtime.ws_max_pending_frames': { fallback: 32, min: 1, max: 256 },
  'network.live_watch_check_ms': { fallback: 1000, min: 250, max: 10000 },
};

describe('live settings (P-1003)', () => {
  test('before the first refresh every key reads its fallback', () => {
    const settings = fixedLiveSettings();
    const get = settings.register(SPECS);
    expect(get['realtime.ws_max_pending_frames']()).toBe(32);
    expect(settings.get('network.live_watch_check_ms')).toBe(1000);
  });

  test('a refresh takes each value within its bounds; anything else reads the fallback', async () => {
    let stored = new Map<string, unknown>([
      ['realtime.ws_max_pending_frames', 64],
      ['network.live_watch_check_ms', 99999],
    ]);
    let asked: readonly string[] = [];
    const settings = createLiveSettings({
      read: (keys) => {
        asked = keys;
        return Promise.resolve(stored);
      },
    });
    const get = settings.register(SPECS);
    await settings.refresh();
    expect([...asked].sort()).toEqual(Object.keys(SPECS).sort());
    expect(get['realtime.ws_max_pending_frames']()).toBe(64);
    expect(get['network.live_watch_check_ms']()).toBe(1000);
    // An admin's next edit is taken on the next refresh; unset, a fraction or a string fall back.
    for (const value of [null, 2.5, '64', undefined]) {
      stored = new Map([['realtime.ws_max_pending_frames', value]]);
      await settings.refresh();
      expect(get['realtime.ws_max_pending_frames']()).toBe(32);
    }
  });

  test('a failed refresh keeps the last good values and is reported once', async () => {
    let fail = false;
    const errors: unknown[] = [];
    const settings = createLiveSettings({
      read: () =>
        fail
          ? Promise.reject(new Error('database down'))
          : Promise.resolve(new Map([['realtime.ws_max_pending_frames', 8]])),
      onError: (error) => errors.push(error),
    });
    const get = settings.register(SPECS);
    await settings.refresh();
    fail = true;
    await settings.refresh();
    expect(get['realtime.ws_max_pending_frames']()).toBe(8);
    expect(errors).toHaveLength(1);
  });

  test('one key registered by two modules must agree; an unregistered key is refused', () => {
    const settings = fixedLiveSettings();
    settings.register(SPECS);
    expect(() =>
      settings.register({ 'realtime.ws_max_pending_frames': { fallback: 32, min: 1, max: 256 } }),
    ).not.toThrow();
    expect(() =>
      settings.register({ 'realtime.ws_max_pending_frames': { fallback: 16, min: 1, max: 256 } }),
    ).toThrow(/different specs/);
    expect(() => settings.get('not.registered')).toThrow(/not registered/);
  });

  test('start refreshes at once and on its interval; stop ends it', async () => {
    let reads = 0;
    const settings = createLiveSettings({
      read: () => {
        reads += 1;
        return Promise.resolve(new Map());
      },
      refreshMs: 20,
    });
    settings.register(SPECS);
    settings.start();
    settings.start();
    await Bun.sleep(55);
    settings.stop();
    const seen = reads;
    expect(seen).toBeGreaterThanOrEqual(2);
    await Bun.sleep(40);
    expect(reads).toBe(seen);
  });
});
