import { ProblemError } from '../../../platform/errors';
import type { LivenessVendor } from '../application/liveness-ports';

/**
 * PLACEHOLDER (GAP-MOD06-19): the AWS Face Liveness adapter waits for the owner's credentials and
 * KMS key. Outside production a stand-in vendor opens a session with no real credentials and
 * passes every check; in production every call refuses with 503, so no member is ever passed by
 * the stand-in.
 */
export const placeholderLivenessVendor = (appEnv: string): LivenessVendor => {
  const refuse = () => Promise.reject(new ProblemError('dependency_unavailable'));
  return {
    name: 'placeholder',
    createSession: () =>
      appEnv === 'production'
        ? refuse()
        : Promise.resolve({
            vendorSessionId: crypto.randomUUID(),
            client: { vendor: 'placeholder' },
          }),
    fetchResult: () =>
      appEnv === 'production' ? refuse() : Promise.resolve({ result: 'pass', confidence: null }),
  };
};
