import { createFieldCipher, fieldKeySourceFromEnv, type FieldCipher } from '@1minitman/storage';

// MOD-06-WRK-followup-liveness-template (P-0423, TRX-226): where a passed face check's template
// comes from, and how its vendor reference is sealed in `face_templates` (TRX-199: only the worker
// reads that table).

/** The sealed column, as the field cipher binds it (`'<table>.<column>'`, row id = `user_id`). */
export const FACE_TEMPLATE_REF_COLUMN = 'face_templates.vendor_template_ref_enc';

/**
 * The vendor's handle on a passed session's face template, and the fingerprint duplicate checks
 * compare. The AWS adapter implements it when the owner provides credentials (GAP-MOD06-19).
 */
export interface LivenessTemplateSource {
  readonly name: string;
  fetchTemplate(input: {
    vendor: string;
    vendorSessionId: string;
    signal?: AbortSignal;
  }): Promise<{ templateRef: Uint8Array; dedupeFingerprint: Uint8Array | null }>;
}

/**
 * P-1362 (TRX-1137): the session's face cannot be had any more (no FaceId was kept when it passed,
 * or the kept one will not open). Not a retry: the job sends the session to manual review instead.
 */
export class FaceNotKeptError extends Error {
  override readonly name = 'FaceNotKeptError';
  constructor(readonly reason: 'no_face_ref' | 'face_ref_unreadable') {
    super(`the face of this check was not kept (${reason})`);
  }
}

export class PlaceholderTemplateSourceError extends Error {
  constructor() {
    super('no liveness vendor is configured for templates (GAP-MOD06-19)');
    this.name = 'PlaceholderTemplateSourceError';
  }
}

/**
 * PLACEHOLDER (GAP-MOD06-19): outside production a stand-in reference and no fingerprint (so no
 * duplicate is ever claimed); in production every call refuses, so nothing is stored as a template
 * that is not one and the session waits for a real adapter.
 */
export const placeholderTemplateSource = (appEnv: string): LivenessTemplateSource => ({
  name: 'placeholder',
  fetchTemplate: ({ vendorSessionId }) =>
    appEnv === 'production'
      ? Promise.reject(new PlaceholderTemplateSourceError())
      : Promise.resolve({
          templateRef: new TextEncoder().encode(`placeholder:${vendorSessionId}`),
          dedupeFingerprint: null,
        }),
});

/** One face of another account the duplicate search found, at the search's threshold or above. */
export interface DuplicateFaceMatch {
  /** The vendor's reference of that face (for AWS, the collection's FaceId). */
  faceId: string;
  /** 0 to 100. */
  similarity: number;
}

/**
 * P-1467 (TRX-1242, GAP-MOD06-36): the faces in the vendor's collection like a new template's. It
 * flags for review only; nothing decides on it. `null`: the search is off (its threshold not set).
 * Only the AWS adapter implements it, so without the AWS settings there is no search.
 */
export interface DuplicateFaceSearch {
  search(faceId: string): Promise<DuplicateFaceMatch[] | null>;
}

export interface LivenessTemplateSettings {
  /** Null when no field-encryption key is set: the job then fails and the session waits. */
  cipher: FieldCipher | null;
  source: LivenessTemplateSource;
  /** P-1467: present only with the AWS face collection configured. */
  duplicates?: DuplicateFaceSearch;
}

export const livenessTemplateSettingsFromEnv = (
  env: Record<string, string | undefined>,
): LivenessTemplateSettings => {
  const appEnv = env.APP_ENV ?? 'local';
  const source = fieldKeySourceFromEnv({
    APP_ENV: appEnv,
    FIELD_ENCRYPTION_KEY: env.FIELD_ENCRYPTION_KEY ?? '',
    AWS_REGION: env.AWS_REGION ?? '',
    AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID ?? '',
    AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY ?? '',
    AWS_KMS_KEY_ID: env.AWS_KMS_KEY_ID ?? '',
  });
  return {
    cipher: source ? createFieldCipher(source) : null,
    source: placeholderTemplateSource(appEnv),
  };
};

export const livenessTemplateSettingsFromProcess = () =>
  livenessTemplateSettingsFromEnv(process.env);
