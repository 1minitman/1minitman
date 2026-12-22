import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { DeviceBans } from '../application/device-bans';

/** `risk_devices` (MOD-09's A17 device ban) read by fingerprint hash (P-0864, TRX-638). */
export const postgresDeviceBans = (database: Database): DeviceBans => ({
  async isBanned(fingerprintHash) {
    const [row] = await database.db.execute<{ banned: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM risk_devices
                      WHERE fingerprint_hash = ${Buffer.from(fingerprintHash, 'hex')}
                        AND banned_at IS NOT NULL) AS banned`);
    return row?.banned === true;
  },
});
