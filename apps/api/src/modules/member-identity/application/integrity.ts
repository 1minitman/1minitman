import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import { integrityAllows, type IntegrityVerdict } from '../domain/device';
import type { IntegrityVerifier } from './credential-ports';

/**
 * Rule 10 ([TR §13.2], THR-14, THR-70): the Play Integrity / App Attest verdict is checked at
 * sign-up and sign-in, and the caller stores it on the device row. `failed` is 403
 * `integrity_failed`; `unavailable` goes on and is logged as a security event.
 */
export const checkIntegrity = async (
  verifier: IntegrityVerifier,
  logger: Logger,
  input: Parameters<IntegrityVerifier['verify']>[0],
): Promise<IntegrityVerdict> => {
  const verdict = await verifier.verify(input);
  if (verdict === 'unavailable') {
    logger.warn('device integrity verdict unavailable', { platform: input.platform });
  }
  if (!integrityAllows(verdict)) throw new ProblemError('integrity_failed');
  return verdict;
};
