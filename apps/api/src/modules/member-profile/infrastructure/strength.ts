import type { Tx } from '@1minitman/db';
import { recomputeStrength } from '../application/profile';
import type { StrengthPlan } from '../application/ports';
import type { Strength } from '../domain/strength';
import { profileTx } from './profile-store';

/**
 * Recomputes and stores `profiles.profile_strength` inside an open member transaction: for the
 * other profile writes (MOD-04-API-02's answers), in the same transaction as the write.
 */
export const recomputeProfileStrength = (
  tx: Tx,
  memberId: string,
  plan: StrengthPlan,
): Promise<Strength> => recomputeStrength(profileTx(tx, memberId), plan);
