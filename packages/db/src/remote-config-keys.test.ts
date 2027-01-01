import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import {
  PUBLIC_REMOTE_CONFIG_KEYS,
  REMOTE_CONFIG_KEYS,
  type RemoteConfigValue,
} from './generated/remote-config-keys';
import {
  readRemoteConfigKeys,
  renderRemoteConfigKeys,
  specOf,
  type RemoteConfigKeyRow,
} from './remote-config-keys';
import { databaseReady } from './test-env';

// MOD-02-DB-01: the typed remote-config key registry. The renderer is tested on its own; on
// PostgreSQL, the committed file must equal what the migrated database renders, so a migration
// that adds or retypes a key fails here until `pnpm db:config-keys` is run.
const row = (over: Partial<RemoteConfigKeyRow> = {}): RemoteConfigKeyRow => ({
  key: 'intro.window_hours',
  value_type: 'int',
  is_public: true,
  permission_key: 'config.remote',
  unit: 'hours',
  min_value: '1',
  max_value: '72.5',
  group_key: 'intro',
  seeded_empty: false,
  ...over,
});

describe('the registry renderer', () => {
  test('a row becomes its spec, numbers parsed and nulls kept', () => {
    expect(specOf(row())).toEqual({
      valueType: 'int',
      isPublic: true,
      permissionKey: 'config.remote',
      unit: 'hours',
      min: 1,
      max: 72.5,
      group: 'intro',
    });
    expect(specOf(row({ unit: null, min_value: null, max_value: null, group_key: null }))).toEqual({
      valueType: 'int',
      isPublic: true,
      permissionKey: 'config.remote',
      unit: null,
      min: null,
      max: null,
      group: null,
    });
  });

  test('P-0902: a text key seeded empty says so; no other key carries the field', () => {
    const empty = row({ key: 'email.logo_url', value_type: 'string', seeded_empty: true });
    expect(specOf(empty)).toMatchObject({ valueType: 'string', seededEmpty: true });
    expect(specOf(row())).not.toHaveProperty('seededEmpty');
    expect(renderRemoteConfigKeys([empty])).toContain(
      "    group: 'intro',\n    seededEmpty: true,\n  },",
    );
    expect(REMOTE_CONFIG_KEYS['email.logo_url']).toMatchObject({ seededEmpty: true });
    expect(REMOTE_CONFIG_KEYS['billing.apple_refund_url']).not.toHaveProperty('seededEmpty');
  });

  test('it renders each key as a typed entry', () => {
    const source = renderRemoteConfigKeys([row(), row({ key: 'app.name', value_type: 'string' })]);
    expect(source).toContain(
      "  'intro.window_hours': {\n    valueType: 'int',\n    isPublic: true,\n    permissionKey: 'config.remote',\n    unit: 'hours',\n    min: 1,\n    max: 72.5,\n    group: 'intro',\n  },",
    );
    expect(source).toContain("  'app.name': {\n    valueType: 'string',");
    expect(source).toContain('} as const satisfies Record<string, RemoteConfigKeySpec>;');
  });

  test('it refuses a key or a text it cannot write as a literal', () => {
    expect(() => renderRemoteConfigKeys([row({ key: "bad'key" })])).toThrow(
      'key cannot be rendered',
    );
    expect(() => renderRemoteConfigKeys([row({ unit: "it's" })])).toThrow('cannot be rendered');
    expect(() => renderRemoteConfigKeys([row({ group_key: 'a\\b' })])).toThrow(
      'cannot be rendered',
    );
  });
});

describe('the generated registry', () => {
  test('keys are typed by their value type', () => {
    const hours: RemoteConfigValue<'admin.invite_valid_hours'> = 48;
    expect(hours).toBe(48);
    expect(REMOTE_CONFIG_KEYS['admin.invite_valid_hours'].valueType).toBe('int');
    expect(REMOTE_CONFIG_KEYS['app.recommended_update_snooze_days']).toMatchObject({
      valueType: 'int',
      isPublic: true,
    });
  });

  test('the public keys are the ones marked public', () => {
    // 47 until 0018 removed the public login.lockout_minutes (TRX-131); 0030 adds the public
    // site.help_cache_limit (TRX-170); 0051 adds the public prompts.remove_undo_seconds (TRX-203);
    // 0052 adds media.upload.mime_types and media.upload.max_bytes (TRX-204); 0055 adds the public
    // appeals.restricted_text_max (GAP-MOD05-05); 0057's admin.member360_overview_items is not
    // public (GAP-MOD05-11); 0066 adds the public
    // discovery.distance_bands_km (TRX-233); 0084 adds chat.voice_max_seconds and
    // chat.images_per_message_max (P-0450); 0111 (P-0503) adds appeals.evidence_max, public. 0113 adds the three public store links (GAP-MOD10-08, TRX-293). 0158 adds groups.reaction_set (GAP-MOD12-36); 0175 adds groups.pinned_max (GAP-MOD12-45).
    // 0224 adds the public discovery.distance_steps_km (TRX-552, P-0777). 0234 adds the public
    // chat.reaction_set (GAP-MOD08-09, P-0805). 0258 adds the public billing.web_app_url
    // (TRX-676, P-0901). 0277 adds the public analytics.client (GAP-MOD18-02, P-0978). 0290 adds
    // the public reports.screenshots_max (GAP-MOD09-20, P-1008). 0348 adds the public
    // groups.icon_keys (GAP-MOD12-26, P-1266). 0374 adds the public
    // preferences.pool_low_threshold (GAP-MOD04-05) and realtime.poll_seconds (GAP-MOD08-60),
    // P-1408.
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toHaveLength(68);
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('preferences.pool_low_threshold');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('realtime.poll_seconds');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('groups.icon_keys');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('reports.screenshots_max');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('analytics.client');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('chat.reaction_set');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('discovery.distance_steps_km');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('groups.pinned_max');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('groups.reaction_set');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('prompts.remove_undo_seconds');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).not.toContain('admin.member360_overview_items');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('appeals.restricted_text_max');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('discovery.distance_bands_km');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('chat.voice_max_seconds');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('site.help_cache_limit');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).toContain('app.recommended_update_snooze_days');
    expect(PUBLIC_REMOTE_CONFIG_KEYS).not.toContain('admin.invite_valid_hours');
  });
});

// The registry reads every column, which only the admin login may (migration 0095).
const url = process.env.ADMIN_DATABASE_URL;
const sql = databaseReady({ ADMIN_DATABASE_URL: url }) ? postgres(url ?? '', { max: 1 }) : null;
afterAll(() => sql?.end());

describe.skipIf(!sql)('the registry on PostgreSQL', () => {
  test('the committed file is what the migrated database renders', async () => {
    const rows = (await readRemoteConfigKeys(sql!)).filter((each) => !each.key.startsWith('test.'));
    const committed = await Bun.file(
      new URL('./generated/remote-config-keys.ts', import.meta.url),
    ).text();
    expect(committed).toBe(renderRemoteConfigKeys(rows));
    expect(Object.keys(REMOTE_CONFIG_KEYS)).toHaveLength(rows.length);
  });
});
