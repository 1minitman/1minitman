import { createDatabase } from '@1minitman/db';
import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { SIGNIN_SETTINGS } from '../../modules/admin-access';
import { ADMIN_GROUPS_PAGE_SETTINGS } from '../../modules/groups';
import { HELP_PAGE_SETTINGS } from '../../modules/help';
import { ADMIN_HELP_PAGE_SETTINGS } from '../../modules/help-admin';
import { MEDIA_HISTORY_SETTINGS } from '../../modules/media-moderation';
import {
  ADMIN_EVENTS_PAGE_SETTINGS,
  ESCALATIONS_PAGE_SETTINGS,
  VENUES_PAGE_SETTINGS,
} from '../../modules/meetups';
import { CHAT_PAGE_SETTINGS, REQUESTS_PAGE_SETTINGS } from '../../modules/messaging';
import { LIVE_WATCH_SETTINGS, NETWORK_STREAM_SETTINGS } from '../../modules/network-live';
import { CASE_HISTORY_SETTINGS } from '../../modules/safety-cases';
import { BLOCKED_BY_MANY_SETTINGS } from '../../modules/safety-risk';
import { RULE_HITS_SETTINGS } from '../../modules/safety-rules';
import { ADMIN_SUPPORT_PAGE_SETTINGS } from '../../modules/support';
import { BODY_LIMIT_SETTINGS } from '../body-limit';
import { IDEMPOTENCY_SETTINGS } from '../idempotency';
import { REDIS_SETTINGS } from '../redis-timeouts';
import { ADMIN_STREAM_SETTINGS, WS_SETTINGS } from '../realtime';
import { createLiveSettings } from './live-settings';
import { remoteConfigRead } from './remote-config-read';

// P-1003 (TRX-779): every key the API reads through the live settings is seeded (migration 0287)
// with the coded default as its value and the code's bounds as its row's bounds, so the console
// refuses exactly what the reader would refuse; and the read the API uses sees them. P-1007
// (TRX-783) adds the list and page sizes (migration 0289).

const url = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const database =
  url && ownerUrl ? createDatabase({ url, surface: 'member', appEnv: 'local', max: 1 }) : null;
const owner = database ? postgres(ownerUrl!, { max: 1, onnotice: () => {} }) : null;

const SPECS = {
  ...BODY_LIMIT_SETTINGS,
  ...WS_SETTINGS,
  ...ADMIN_STREAM_SETTINGS,
  ...NETWORK_STREAM_SETTINGS,
  ...LIVE_WATCH_SETTINGS,
  ...IDEMPOTENCY_SETTINGS,
  ...SIGNIN_SETTINGS,
  ...CHAT_PAGE_SETTINGS,
  ...REQUESTS_PAGE_SETTINGS,
  ...HELP_PAGE_SETTINGS,
  ...VENUES_PAGE_SETTINGS,
  ...ADMIN_HELP_PAGE_SETTINGS,
  ...ADMIN_EVENTS_PAGE_SETTINGS,
  ...ESCALATIONS_PAGE_SETTINGS,
  ...ADMIN_GROUPS_PAGE_SETTINGS,
  ...ADMIN_SUPPORT_PAGE_SETTINGS,
  ...CASE_HISTORY_SETTINGS,
  ...MEDIA_HISTORY_SETTINGS,
  ...RULE_HITS_SETTINGS,
  ...BLOCKED_BY_MANY_SETTINGS,
  // P-1006 (TRX-782, migration 0297).
  ...REDIS_SETTINGS,
};

afterAll(async () => {
  await owner?.end();
  await database?.close();
});

describe.skipIf(!database)(
  'the live settings keys (P-1003 and P-1007, migrations 0287 and 0289)',
  () => {
    test('each key is seeded at its coded default, its row bounded as the code bounds it', async () => {
      const rows = await owner!<{ key: string; min: number; max: number; is_public: boolean }[]>`
      SELECT key, min_value::int AS min, max_value::int AS max, is_public
        FROM remote_config WHERE key IN ${owner!(Object.keys(SPECS))} ORDER BY key`;
      expect(rows.map((r) => r.key)).toEqual(Object.keys(SPECS).sort());
      for (const row of rows) {
        const spec = SPECS[row.key as keyof typeof SPECS];
        expect({ key: row.key, min: row.min, max: row.max, public: row.is_public }).toEqual({
          key: row.key,
          min: spec.min,
          max: spec.max,
          public: false,
        });
      }
      // The values, through the read the API itself uses (the member login).
      const read = await remoteConfigRead(database!)(Object.keys(SPECS));
      for (const [key, spec] of Object.entries(SPECS)) {
        expect({ key, value: read.get(key) }).toEqual({ key, value: spec.fallback });
      }
    });

    test('a refresh through the API database reads every registered key', async () => {
      const settings = createLiveSettings({ read: remoteConfigRead(database!) });
      const get = settings.register(SPECS);
      await settings.refresh();
      for (const [key, spec] of Object.entries(SPECS)) {
        expect(get[key as keyof typeof SPECS]()).toBe(spec.fallback);
      }
    });
  },
);
