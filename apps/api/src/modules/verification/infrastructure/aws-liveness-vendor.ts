import { RekognitionError, type RekognitionClient } from '@1minitman/storage';
import { ProblemError } from '../../../platform/errors';
import type { LivenessVendor, LivenessVendorResult } from '../application/liveness-ports';

// P-1345 (TRX-1120; GAP-MOD06-19): the AWS Face Liveness adapter of MOD-06-API-04's
// `LivenessVendor`, built before the owner's AWS account exists. `main.ts` picks it only when the
// face collection and the access key are set (`rekognitionConfigFromEnv`); otherwise the
// placeholder stands (it refuses in production). Calls and fields are AWS's
// (`CreateFaceLivenessSession`, `GetFaceLivenessSessionResults`, API reference 2016-06-27).
//
// The session's video is streamed to AWS by the member's device, not through us; the device needs
// short-lived AWS credentials (GAP-MOD06-34). No audit images are kept: `Settings.OutputConfig` is
// never set, so AWS stores no session images in S3 (coordinator, 31 Dec 2026).

export const AWS_LIVENESS_VENDOR = 'aws_rekognition';

/**
 * `verification.liveness_pass_confidence` (migration 0361): null while the owner has not set it
 * (GAP-MOD06-35).
 */
export const LIVENESS_PASS_CONFIDENCE_KEY = 'verification.liveness_pass_confidence';

/** A score 0..100, or null for anything else (unset, JSON null, out of range, not a number). */
export const passConfidenceOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;

interface SessionResults {
  Status?: string;
  Confidence?: number;
}

/**
 * Maps a finished session to our result. A SUCCEEDED session passes only at or above the owner's
 * pass mark; with no mark set it goes to review, never passes (AWS gives no threshold: "Customers
 * should make this decision after testing Liveness performance with various confidence score
 * thresholds"; coordinator, 31 Dec 2026). FAILED and EXPIRED fail; CREATED and IN_PROGRESS are
 * still running.
 */
export const livenessResultOf = (
  results: SessionResults,
  passMark: number | null,
): { result: LivenessVendorResult; confidence: number | null } => {
  const confidence = typeof results.Confidence === 'number' ? results.Confidence : null;
  switch (results.Status) {
    case 'CREATED':
    case 'IN_PROGRESS':
      return { result: 'pending', confidence };
    case 'FAILED':
    case 'EXPIRED':
      return { result: 'fail', confidence };
    case 'SUCCEEDED':
      if (passMark === null || confidence === null) return { result: 'review', confidence };
      return { result: confidence >= passMark ? 'pass' : 'fail', confidence };
    default:
      // A status AWS does not document: never a pass.
      throw new ProblemError('provider_error');
  }
};

/** An AWS failure as the route answers it: 504 when it timed out, else 502. */
const asProblem = (error: unknown): never => {
  if (error instanceof ProblemError) throw error;
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') {
    throw new ProblemError('provider_timeout');
  }
  if (error instanceof RekognitionError) throw new ProblemError('provider_error');
  throw error;
};

export const awsLivenessVendor = (deps: {
  client: RekognitionClient;
  /** The owner's pass mark, read on every result (`verification.liveness_pass_confidence`). */
  passConfidence: () => Promise<number | null>;
}): LivenessVendor => ({
  name: AWS_LIVENESS_VENDOR,
  async createSession() {
    try {
      const out = await deps.client.call<{ SessionId?: string }>('CreateFaceLivenessSession', {});
      if (!out.SessionId) throw new ProblemError('provider_error');
      return {
        vendorSessionId: out.SessionId,
        client: {
          vendor: AWS_LIVENESS_VENDOR,
          sessionId: out.SessionId,
          region: deps.client.region,
        },
      };
    } catch (error) {
      return asProblem(error);
    }
  },
  async fetchResult({ vendorSessionId }) {
    try {
      const results = await deps.client.call<SessionResults>('GetFaceLivenessSessionResults', {
        SessionId: vendorSessionId,
      });
      return livenessResultOf(results, await deps.passConfidence());
    } catch (error) {
      return asProblem(error);
    }
  },
});
