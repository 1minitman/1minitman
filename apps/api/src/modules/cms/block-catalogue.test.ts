import { describe, expect, test } from 'bun:test';
import {
  CMS_BLOCK_SCHEMAS,
  CMS_LEGACY_BLOCK_KINDS,
  CMS_SETTINGS_SCHEMAS,
  CMS_UNDEFINED_BLOCK_KINDS,
  CMS_UNDEFINED_SETTINGS_KEYS,
  type CmsSettingsKey,
} from '@1minitman/contracts';
import { SITE_BLOCKS_KIND, type SiteSettingKey } from '@1minitman/db/schema';

// MOD-15-API-01 (P-0570): the contracts' block kinds and settings keys are exactly the database's
// (`site_blocks.kind` CHECK, mirrored by the model; the `site_settings.key` CHECK as a type). A
// kind added to the CHECK fails here until it has a schema or is listed as undefined or legacy.

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const settingsKeysMatch: Same<
  CmsSettingsKey | (typeof CMS_UNDEFINED_SETTINGS_KEYS)[number],
  SiteSettingKey
> = true;

describe('the CMS catalogue against the database', () => {
  test('every site_blocks.kind is writable, undefined (GAP-MOD15-20) or legacy, exactly once', () => {
    const contracts = [
      ...Object.keys(CMS_BLOCK_SCHEMAS),
      ...CMS_UNDEFINED_BLOCK_KINDS,
      ...CMS_LEGACY_BLOCK_KINDS,
    ].sort();
    expect(contracts).toEqual([...SITE_BLOCKS_KIND].sort());
  });

  test('every site_settings key has a schema or is listed as undefined', () => {
    expect(settingsKeysMatch).toBe(true);
    expect(Object.keys(CMS_SETTINGS_SCHEMAS).length + CMS_UNDEFINED_SETTINGS_KEYS.length).toBe(16);
  });
});
