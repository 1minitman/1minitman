import { describe, expect, test } from 'bun:test';
import type { Logger } from '../../../platform/logger';
import type { FlagRow } from '../domain/flags';
import type { ConfigCache, ConfigSource } from '../domain/ports';
import type { RemoteConfigRow } from '../domain/remote-config';
import { createPlatformConfig } from './platform-config';

// MOD-02 rules 1–3 and 8 through the config domain, on in-memory ports.
const rows: RemoteConfigRow[] = [
  { key: 'app.recommended_update_snooze_days', value: 3, valueType: 'int', isPublic: true },
  { key: 'intro.window_hours', value: 24, valueType: 'int', isPublic: true },
  { key: 'admin.invite_valid_hours', value: 48, valueType: 'int', isPublic: false },
  { key: 'badge.qa_sample_percent', value: null, valueType: 'int', isPublic: true },
  { key: 'intro.text_max_chars', value: '280', valueType: 'int', isPublic: true },
];
const flags: FlagRow[] = [
  { key: 'calls.enabled', enabled: false, rolloutPercent: 0, rules: {}, isKillSwitch: false },
  { key: 'locale.pcm', enabled: true, rolloutPercent: 100, rules: {}, isKillSwitch: false },
  { key: 'broken.rules', enabled: true, rolloutPercent: 100, rules: { x: 1 }, isKillSwitch: false },
];

const recordingLogger = () => {
  const warnings: { message: string; fields?: Record<string, unknown> }[] = [];
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: (message, fields) => void warnings.push({ message, fields }),
    error: () => {},
    child: () => logger,
  };
  return { logger, warnings };
};

const setup = (cacheOver: Partial<ConfigCache> = {}) => {
  const calls = { remote: 0, flags: 0, overrides: [] as string[], writes: 0 };
  const store: { remote: RemoteConfigRow[] | null; flags: FlagRow[] | null } = {
    remote: null,
    flags: null,
  };
  const source: ConfigSource = {
    loadRemoteConfig: async () => (calls.remote++, rows),
    loadFlags: async () => (calls.flags++, flags),
    loadOverrides: async (userId) => (
      calls.overrides.push(userId),
      new Map([['calls.enabled', true]])
    ),
  };
  const cache: ConfigCache = {
    readRemoteConfig: async () => store.remote,
    writeRemoteConfig: async (all) => void ((store.remote = [...all]), calls.writes++),
    readFlags: async () => store.flags,
    writeFlags: async (all) => void ((store.flags = [...all]), calls.writes++),
    ...cacheOver,
  };
  const { logger, warnings } = recordingLogger();
  return { config: createPlatformConfig({ source, cache, logger }), calls, store, warnings };
};

describe('remote config', () => {
  test('rule 1: the public payload has only is_public keys', async () => {
    const { config } = setup();
    const values = await config.remoteConfig.publicValues();
    expect(values).toEqual({ 'app.recommended_update_snooze_days': 3, 'intro.window_hours': 24 });
    expect(values).not.toHaveProperty('admin.invite_valid_hours');
  });

  test('rule 2: a JSON null key is not set, left out of the payload, and gets the safe default', async () => {
    const { config } = setup();
    expect(await config.remoteConfig.publicValues()).not.toHaveProperty('badge.qa_sample_percent');
    expect(await config.remoteConfig.get('badge.qa_sample_percent')).toBeNull();
    expect(await config.remoteConfig.getOr('badge.qa_sample_percent', 10)).toBe(10);
    expect(await config.remoteConfig.getOr('intro.window_hours', 12)).toBe(24);
    expect(await config.remoteConfig.get('admin.invite_valid_hours')).toBe(48);
  });

  test('a value of the wrong type counts as not set and is logged', async () => {
    const { config, warnings } = setup();
    expect(await config.remoteConfig.getOr('intro.text_max_chars', 280)).toBe(280);
    expect(await config.remoteConfig.publicValues()).not.toHaveProperty('intro.text_max_chars');
    expect(warnings[0]).toEqual({
      message: 'remote_config value does not match its value_type; treated as not set',
      fields: { key: 'intro.text_max_chars', valueType: 'int' },
    });
  });

  test('a key with no row is not set', async () => {
    const { config } = setup();
    expect(await config.remoteConfig.get('app.name' as never)).toBeNull();
  });

  test('rule 3: the first read fills the cache and later reads come from it', async () => {
    const { config, calls, store } = setup();
    await config.remoteConfig.publicValues();
    await Bun.sleep(0);
    expect(store.remote).toHaveLength(rows.length);
    await config.remoteConfig.get('intro.window_hours');
    await config.remoteConfig.publicValues();
    expect(calls.remote).toBe(1);
  });

  test('Redis down: the read uses the database and never fails closed', async () => {
    const { config, calls, warnings } = setup({
      // P-1328: a canary in the message; the log lines carry the error's name only.
      readRemoteConfig: () =>
        Promise.reject(new Error('connection refused canary.member@example.com +447700900123')),
      writeRemoteConfig: () =>
        Promise.reject(new Error('connection refused canary.member@example.com +447700900123')),
    });
    expect(await config.remoteConfig.get('intro.window_hours')).toBe(24);
    await Bun.sleep(0);
    expect(calls.remote).toBe(1);
    expect(warnings.map((w) => w.message)).toEqual([
      'config cache read failed; reading the database',
      'config cache refill failed',
    ]);
    expect(warnings[0]?.fields).toEqual({
      what: 'remote_config',
      error: 'Error',
    });
    expect(JSON.stringify(warnings)).not.toContain('canary.member@example.com');
    expect(JSON.stringify(warnings)).not.toContain('447700900123');
  });

  test('a database failure is not hidden', async () => {
    const { logger } = recordingLogger();
    const config = createPlatformConfig({
      source: {
        loadRemoteConfig: () => Promise.reject(new Error('db down')),
        loadFlags: async () => [],
        loadOverrides: async () => new Map(),
      },
      cache: {
        readRemoteConfig: async () => null,
        writeRemoteConfig: async () => {},
        readFlags: async () => null,
        writeFlags: async () => {},
      },
      logger,
    });
    await expect(config.remoteConfig.publicValues()).rejects.toThrow('db down');
  });
});

describe('flags', () => {
  test('rule 8: every flag evaluated for the caller, with the member override applied', async () => {
    const { config, calls } = setup();
    expect(await config.flags.evaluate({ userId: 'member-1' })).toEqual({
      'calls.enabled': true,
      'locale.pcm': true,
      'broken.rules': false,
    });
    expect(calls.overrides).toEqual(['member-1']);
  });

  test('an anonymous caller reads no overrides', async () => {
    const { config, calls } = setup();
    expect(await config.flags.evaluate({ platform: 'ios' })).toEqual({
      'calls.enabled': false,
      'locale.pcm': true,
      'broken.rules': false,
    });
    expect(calls.overrides).toEqual([]);
  });

  test('rules that do not parse are logged with the flag key', async () => {
    const { config, warnings } = setup();
    await config.flags.evaluate({});
    expect(warnings).toEqual([
      {
        message: 'feature flag rules are not the agreed shape; the flag is off',
        fields: { key: 'broken.rules' },
      },
    ]);
  });

  test('isOn reads one flag; an unknown flag is off', async () => {
    const { config, calls } = setup();
    expect(await config.flags.isOn('locale.pcm', {})).toBe(true);
    expect(await config.flags.isOn('no.such.flag', {})).toBe(false);
    await Bun.sleep(0);
    expect(calls.flags).toBe(1);
  });

  test('Redis down: flags come from the database', async () => {
    const { config, calls } = setup({
      readFlags: () => Promise.reject(new Error('timeout')),
    });
    expect(await config.flags.isOn('locale.pcm', {})).toBe(true);
    expect(calls.flags).toBe(1);
  });
});
