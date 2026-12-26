import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { postgresNumberCountry, postgresSmsCapAlert } from './infrastructure/sms-gate-store';

// P-1051 (TRX-827) on PostgreSQL, as the member API login (app_api): the SMS gate's two database
// adapters. The country of a number comes from `countries.dial_code`; the ops notice goes through
// `raise_sms_cap_alert` (0321), and a refusal there is logged, never thrown.

const memberUrl = process.env.DATABASE_URL;

describe.skipIf(!memberUrl)('the SMS gate adapters (P-1051)', () => {
  let api: Database;
  beforeAll(() => {
    api = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
  });
  afterAll(async () => {
    await api.close();
  });

  test('a number’s country by its dial code; a shared or unknown code has none', async () => {
    const countryOf = postgresNumberCountry(api);
    expect(await countryOf('+2348012345678')).toBe('NG');
    // +1 is shared by more than one country, and no dial code starts with 0 (another suite may
    // seed a test country, so an unused code is not a safe 'unknown').
    expect(await countryOf('+12025550123')).toBeNull();
    expect(await countryOf('+0000000000')).toBeNull();
  });

  test('a reached cap is passed to raise_sms_cap_alert; a refused one is logged, not thrown', async () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    const logger = {
      warn: (message: string) => void warnings.push(message),
      error: (message: string) => void errors.push(message),
    };
    const alert = postgresSmsCapAlert(api, logger);
    const windowStart = new Date(Date.UTC(2026, 11, 26, 12));
    await alert({ policy: 'sms.global', subject: 'all', windowStart });
    expect(warnings).toEqual(['paid-text cap reached']);
    expect(errors).toEqual([]);
    // The function refuses another policy (22023): the adapter logs it and resolves.
    await alert({ policy: 'login.ip' as 'sms.global', subject: 'all', windowStart });
    expect(errors).toEqual(['paid-text cap notice not raised']);
  });
});
