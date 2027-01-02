import { withWorkerTx, readVendorTimeoutSql, type Database } from '@1minitman/db';
import {
  createFieldCipher,
  createRekognitionClient,
  FieldEncryptionUnavailableError,
  fieldKeySourceFromEnv,
  RekognitionError,
  rekognitionConfigFromEnv,
  type FieldCipher,
  type RekognitionClient,
} from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import type { FaceMatcher, FaceMatchResult } from '../media/ports';
import {
  FaceNotKeptError,
  FACE_TEMPLATE_REF_COLUMN,
  placeholderTemplateSource,
  type DuplicateFaceSearch,
  type LivenessTemplateSource,
} from './liveness-template';
import type { LivenessVendorDeletion } from './liveness-vendor';

// P-1360 (TRX-1135; GAP-MOD06-19, P-1345): the worker's half of the AWS face check. One Rekognition
// client serves the three worker ports: the template (IndexFaces into the face collection), the
// deletions (DeleteFaces; the session video has nothing to delete) and the face match of media
// (SearchFacesByImage). The API's half (P-1345) starts sessions and reads their results. Each is
// used only when the face collection and the AWS key are set (`rekognitionConfigFromEnv`), as on
// the API; otherwise the placeholders stand.

/** The vendor name the API's adapter stores on a session (`AWS_LIVENESS_VENDOR`, P-1345). */
export const AWS_REKOGNITION_VENDOR = 'aws_rekognition';

/** `media.face_match_threshold` (migration 0361): percent; JSON null is "not set". */
export const FACE_MATCH_THRESHOLD_KEY = 'media.face_match_threshold';

/** Rekognition's image API reads JPEG and PNG only. */
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png']);

/** AWS's ceiling on `SearchFacesByImage`'s MaxFaces: every face at or above the mark comes back. */
export const SEARCH_MAX_FACES = 4096;

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

interface SearchFacesResult {
  FaceMatches?: { Similarity?: number; Face?: { FaceId?: string } }[];
}

/** The sealed FaceId's column label, as the API seals it (`LIVENESS_FACE_REF_COLUMN`, P-1362). */
export const LIVENESS_FACE_REF_COLUMN = 'liveness_sessions.vendor_face_ref_enc';

/**
 * The template of a passed session (coordinator, 31 Dec 2026). AWS keeps a session's data for three
 * minutes ("a SessionId expires 3 minutes after it's sent, making all Liveness data associated
 * with the session (e.g., sessionID, reference image, audit images, etc.) unavailable", API
 * reference, CreateFaceLivenessSession), so the member API indexes the face when it reads the
 * passed result and keeps the FaceId sealed on the session (P-1362, TRX-1137, migration 0364).
 * This opens it; the template reference is that FaceId, sealed again for `face_templates`. No
 * duplicate fingerprint is given (GAP-MOD06-36). A session with no FaceId, or one that will not
 * open, is a `FaceNotKeptError`: the job sends it to a person instead of retrying. A session
 * another vendor ran keeps the placeholder's answer (which refuses in production).
 */
export const awsTemplateSource = (deps: {
  database: Database;
  cipher: FieldCipher | null;
  appEnv: string;
}): LivenessTemplateSource => {
  const fallback = placeholderTemplateSource(deps.appEnv);
  return {
    name: AWS_REKOGNITION_VENDOR,
    async fetchTemplate(input) {
      if (input.vendor !== AWS_REKOGNITION_VENDOR) return fallback.fetchTemplate(input);
      const [row] = await withWorkerTx(deps.database, (tx) =>
        tx.execute<{ id: string; ref: Uint8Array | null }>(sql`
          SELECT id::text AS id, vendor_face_ref_enc AS ref FROM liveness_sessions
           WHERE vendor = ${AWS_REKOGNITION_VENDOR} AND vendor_session_id = ${input.vendorSessionId}`),
      );
      if (!row?.ref || row.ref.length === 0) throw new FaceNotKeptError('no_face_ref');
      if (!deps.cipher)
        throw new Error('field encryption is not configured: the FaceId cannot be opened');
      let faceId: Uint8Array;
      try {
        faceId = await deps.cipher.decrypt(LIVENESS_FACE_REF_COLUMN, row.id, row.ref);
      } catch (error) {
        if (error instanceof FieldEncryptionUnavailableError) throw error;
        throw new FaceNotKeptError('face_ref_unreadable');
      }
      return { templateRef: faceId, dedupeFingerprint: null };
    },
  };
};

/**
 * The deletions (coordinator, 31 Dec 2026): a template is the collection's face, removed with
 * DeleteFaces (a face already gone is not reported and counts as deleted). A session's video is
 * never stored at AWS (no `OutputConfig`, Q5), so there is nothing to call. A template another
 * vendor made (the placeholder, never in production) has nothing at AWS either.
 */
export const awsLivenessVendor = (client: RekognitionClient): LivenessVendorDeletion => ({
  name: AWS_REKOGNITION_VENDOR,
  async deleteTemplate({ vendor, templateRef }) {
    if (vendor !== AWS_REKOGNITION_VENDOR) return;
    await client.call('DeleteFaces', {
      CollectionId: client.collectionId,
      FaceIds: [new TextDecoder().decode(templateRef)],
    });
  },
  deleteSessionVideo: () => Promise.resolve(),
});

export interface AwsFaceMatcherOptions {
  client: RekognitionClient;
  /** The member's live FaceId, unsealed; null when there is none at AWS. */
  faceIdOf: (userId: string) => Promise<string | null>;
  /** `media.face_match_threshold`; null while the owner has not set it (GAP-MOD06-35). */
  threshold: () => Promise<number | null>;
}

const review = { result: 'manual_review' as FaceMatchResult, score: null, faceCount: null };

/**
 * The face match of a photo (coordinator, 31 Dec 2026): SearchFacesByImage at the owner's mark.
 * The member's own face at or above it is a match. Everything else goes to a person, never to
 * `no_match`: no mark set, a clip or a file the image API cannot read (frame extraction is
 * GAP-MOD06-37), no face in the picture, or only other faces (a member in bad light often scores
 * below the mark; the owner may switch that case to `no_match` after testing, GAP-MOD06-35).
 * `faceCount` stays null: this call does not count faces.
 */
export const awsFaceMatcher = (options: AwsFaceMatcherOptions): FaceMatcher => ({
  async compare({ userId, kind, rendition }) {
    if (kind !== 'photo' || !IMAGE_MIMES.has(rendition.mime)) return review;
    const threshold = await options.threshold();
    if (threshold === null) return review;
    const faceId = await options.faceIdOf(userId);
    if (!faceId) return review;
    let found: SearchFacesResult;
    try {
      found = await options.client.call<SearchFacesResult>('SearchFacesByImage', {
        CollectionId: options.client.collectionId,
        Image: { Bytes: base64(rendition.bytes) },
        FaceMatchThreshold: threshold,
        MaxFaces: SEARCH_MAX_FACES,
        QualityFilter: 'AUTO',
      });
    } catch (error) {
      // AWS answers InvalidParameterException when it finds no face in the picture.
      if (error instanceof RekognitionError && error.type === 'InvalidParameterException') {
        return review;
      }
      throw error;
    }
    const own = found.FaceMatches?.find((match) => match.Face?.FaceId === faceId);
    if (!own) return review;
    return { result: 'match', score: own.Similarity ?? null, faceCount: null };
  },
});

/** `verification.duplicate_face_threshold` (migration 0384): percent, 80 seeded; null turns it off. */
export const DUPLICATE_FACE_THRESHOLD_KEY = 'verification.duplicate_face_threshold';

/**
 * P-1467 (TRX-1242; GAP-MOD06-36, coordinator ruling Q2 a, 31 Dec 2026): SearchFaces with a new
 * template's FaceId, at the admin's threshold. Every face of the collection at or above it comes
 * back but the member's own (AWS leaves the searched face out). It flags for review only.
 */
export const awsDuplicateSearch = (options: {
  client: RekognitionClient;
  threshold: () => Promise<number | null>;
  /** P-1477: `verification.duplicate_face_search_enabled`; false (the seed) makes no call at all. */
  enabled: () => Promise<boolean>;
}): DuplicateFaceSearch => ({
  async search(faceId) {
    // P-1477 (TRX-1252, GAP-MOD06-39): off until the biometric notice names the search.
    if (!(await options.enabled())) return null;
    const threshold = await options.threshold();
    if (threshold === null) return null;
    // Each call is bounded by vendors.aws.timeout_ms, as every Rekognition call is.
    const found = await options.client.call<SearchFacesResult>('SearchFaces', {
      CollectionId: options.client.collectionId,
      FaceId: faceId,
      FaceMatchThreshold: threshold,
      MaxFaces: SEARCH_MAX_FACES,
    });
    return (found.FaceMatches ?? []).flatMap((match) =>
      match.Face?.FaceId && match.Face.FaceId !== faceId
        ? [{ faceId: match.Face.FaceId, similarity: match.Similarity ?? threshold }]
        : [],
    );
  },
});

/** `verification.duplicate_face_search_enabled` (migration 0385): true only when set to true. */
export const DUPLICATE_FACE_SEARCH_ENABLED_KEY = 'verification.duplicate_face_search_enabled';

export const readDuplicateFaceSearchEnabled = async (database: Database): Promise<boolean> => {
  const [row] = await database.sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${DUPLICATE_FACE_SEARCH_ENABLED_KEY}`;
  return row?.value === true;
};

export const readDuplicateFaceThreshold = async (database: Database): Promise<number | null> => {
  const [row] = await database.sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${DUPLICATE_FACE_THRESHOLD_KEY}`;
  return thresholdOf(row?.value ?? null);
};

/** A number from 0 to 100, else null ("not set", or a value the key's bounds refuse). */
export const thresholdOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;

export const readFaceMatchThreshold = async (database: Database): Promise<number | null> => {
  const [row] = await database.sql<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${FACE_MATCH_THRESHOLD_KEY}`;
  return thresholdOf(row?.value ?? null);
};

/** The member's live AWS FaceId, unsealed (TRX-199: only the worker reads `face_templates`). */
export const readFaceId = async (
  database: Database,
  cipher: FieldCipher,
  userId: string,
): Promise<string | null> => {
  const [row] = await withWorkerTx(database, (tx) =>
    tx.execute<{ ref: Uint8Array }>(sql`
      SELECT vendor_template_ref_enc AS ref FROM face_templates
       WHERE user_id = ${userId}::uuid AND deleted_at IS NULL AND vendor = ${AWS_REKOGNITION_VENDOR}`),
  );
  if (!row) return null;
  const ref = await cipher.decrypt(FACE_TEMPLATE_REF_COLUMN, userId, row.ref);
  return new TextDecoder().decode(ref);
};

/**
 * The Rekognition client for the process's settings, or null while the face collection is not
 * set. Throws in production on a collection without a region or a complete key. Each call reads
 * `vendors.aws.timeout_ms`, as the API's half does.
 */
export const rekognitionFromEnv = (
  database: Database,
  env: Record<string, string | undefined> = process.env,
): RekognitionClient | null => {
  const config = rekognitionConfigFromEnv(
    {
      APP_ENV: env.APP_ENV?.trim() || 'local',
      AWS_REGION: env.AWS_REGION ?? '',
      AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID ?? '',
      AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY ?? '',
      AWS_REKOGNITION_COLLECTION_ID: env.AWS_REKOGNITION_COLLECTION_ID ?? '',
    },
    { timeoutMs: () => readVendorTimeoutSql(database.sql, 'vendors.aws.timeout_ms') },
  );
  return config ? createRekognitionClient(config) : null;
};

/** The field cipher for the process's settings, or null when no field key is set. */
export const fieldCipherFromEnv = (
  env: Record<string, string | undefined> = process.env,
): FieldCipher | null => {
  const source = fieldKeySourceFromEnv({
    APP_ENV: env.APP_ENV?.trim() || 'local',
    FIELD_ENCRYPTION_KEY: env.FIELD_ENCRYPTION_KEY?.trim() ?? '',
    AWS_REGION: env.AWS_REGION?.trim() ?? '',
    AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID?.trim() ?? '',
    AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY?.trim() ?? '',
    AWS_KMS_KEY_ID: env.AWS_KMS_KEY_ID?.trim() ?? '',
  });
  return source ? createFieldCipher(source) : null;
};

/**
 * The face matcher for one run: the AWS one when the collection is set, else `fallback` (the
 * placeholder). Without a field key the member's FaceId cannot be opened, so every photo goes to a
 * person.
 */
export const faceMatcherForRun = (
  database: Database,
  fallback: () => FaceMatcher,
  env: Record<string, string | undefined> = process.env,
): FaceMatcher => {
  const client = rekognitionFromEnv(database, env);
  if (!client) return fallback();
  const cipher = fieldCipherFromEnv(env);
  return awsFaceMatcher({
    client,
    faceIdOf: (userId) => (cipher ? readFaceId(database, cipher, userId) : Promise.resolve(null)),
    threshold: () => readFaceMatchThreshold(database),
  });
};
