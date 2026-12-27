import { createFieldCipher, fieldKeySourceFromEnv, type FieldCipher } from '@1minitman/storage';
import { appEnvFromProcess } from '../config/env';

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

export interface LivenessTemplateSettings {
  /** Null when no field-encryption key is set: the job then fails and the session waits. */
  cipher: FieldCipher | null;
  source: LivenessTemplateSource;
}

export const livenessTemplateSettingsFromEnv = (
  env: Record<string, string | undefined>,
): LivenessTemplateSettings => {
  const appEnv = appEnvFromProcess(env);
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
