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
  ReferenceImage?: { Bytes?: string };
}

interface IndexFacesResult {
  FaceRecords?: { Face?: { FaceId?: string } }[];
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

/**
 * P-1362 (TRX-1137): the face template of a passed session, made while AWS still has its image.
 * AWS keeps a session's data for three minutes ("a SessionId expires 3 minutes after it's sent,
 * making all Liveness data associated with the session (e.g., sessionID, reference image, audit
 * images, etc.) unavailable", API reference, CreateFaceLivenessSession), so the reference image of
 * the result just read is indexed into the face collection now (one face, quality filter AUTO, no
 * `ExternalImageId` but the index time: no member id goes to AWS) and only its FaceId is kept. Any failure (no image,
 * no face, a refusal, the timeout) answers null: the caller sends the check to manual review.
 */
const indexFace = async (
  client: RekognitionClient,
  image: string | undefined,
  timeoutMs: number,
): Promise<string | null> => {
  if (!image) return null;
  try {
    const indexed = await client.call<IndexFacesResult>(
      'IndexFaces',
      {
        CollectionId: client.collectionId,
        Image: { Bytes: image },
        MaxFaces: 1,
        QualityFilter: 'AUTO',
        DetectionAttributes: [],
        // P-1368 (TRX-1143): the index time only, never member data, so the daily reconcile can
        // tell a face just indexed from a stray (ListFaces gives no time).
        ExternalImageId: `t${Math.floor(Date.now() / 1000)}`,
      },
      { timeoutMs },
    );
    return indexed.FaceRecords?.[0]?.Face?.FaceId ?? null;
  } catch {
    return null;
  }
};

export const awsLivenessVendor = (deps: {
  client: RekognitionClient;
  /** The owner's pass mark, read on every result (`verification.liveness_pass_confidence`). */
  passConfidence: () => Promise<number | null>;
  /** IndexFaces' own timeout (`vendors.aws.index_faces_timeout_ms`, migration 0364). */
  indexTimeoutMs: () => Promise<number>;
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
  /** P-1362: a FaceId indexed but never recorded is removed from the face collection. */
  async discardFace(faceId) {
    await deps.client.call('DeleteFaces', {
      CollectionId: deps.client.collectionId,
      FaceIds: [faceId],
    });
  },
  async fetchResult({ vendorSessionId }) {
    try {
      const results = await deps.client.call<SessionResults>('GetFaceLivenessSessionResults', {
        SessionId: vendorSessionId,
      });
      const outcome = livenessResultOf(results, await deps.passConfidence());
      if (outcome.result !== 'pass') return outcome;
      // P-1362: indexed only by the request that claims the session (liveness-step.ts).
      const image = results.ReferenceImage?.Bytes;
      return {
        ...outcome,
        indexFace: async () => indexFace(deps.client, image, await deps.indexTimeoutMs()),
      };
    } catch (error) {
      return asProblem(error);
    }
  },
});
