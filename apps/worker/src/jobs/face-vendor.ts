import type { Database } from '@1minitman/db';
import type { KeptFaces } from '../erasure/kept-faces';
import { placeholderProvidersFromProcess } from '../media/placeholders';
import type { FaceReconcileDeps } from '../verification/face-reconcile';
import type { FaceMatcher, MediaProviders } from '../media/ports';
import {
  awsDuplicateSearch,
  awsLivenessVendor,
  awsTemplateSource,
  readDuplicateFaceSearchEnabled,
  readDuplicateFaceThreshold,
  fieldCipherFromEnv,
  faceMatcherForRun,
  rekognitionFromEnv,
} from '../verification/aws-face';
import {
  livenessTemplateSettingsFromEnv,
  type LivenessTemplateSettings,
} from '../verification/liveness-template';
import {
  placeholderLivenessVendor,
  type LivenessVendorDeletion,
} from '../verification/liveness-vendor';
import { faceTemplateDeleteFromProcess, type FaceTemplateDeleteDeps } from './face-template-delete';

// P-1360 (TRX-1135): the face check's worker ports for one run. With the face collection and the
// AWS key set (as on the API, P-1345) each is the AWS adapter; otherwise the placeholder, as before.
// Read when each run starts, so a setting changed on a redeploy takes effect without a restart.

const appEnvOf = (env: Record<string, string | undefined>) => env.APP_ENV?.trim() || 'local';

/** liveness.template: the template source. */
export const livenessTemplateSettingsForRun = (
  database: Database,
  env: Record<string, string | undefined> = process.env,
): LivenessTemplateSettings => {
  const settings = livenessTemplateSettingsFromEnv(env);
  const client = rekognitionFromEnv(database, env);
  return client
    ? {
        ...settings,
        source: awsTemplateSource({ database, cipher: settings.cipher, appEnv: appEnvOf(env) }),
        // P-1467: the duplicate search, only with the AWS face collection configured.
        duplicates: awsDuplicateSearch({
          client,
          threshold: () => readDuplicateFaceThreshold(database),
          enabled: () => readDuplicateFaceSearchEnabled(database),
        }),
      }
    : settings;
};

/** liveness.purge: the session video's deletion. */
export const livenessVendorForRun = (
  database: Database,
  env: Record<string, string | undefined> = process.env,
): LivenessVendorDeletion => {
  const client = rekognitionFromEnv(database, env);
  return client ? awsLivenessVendor(client) : placeholderLivenessVendor(appEnvOf(env));
};

/** face_template.delete: the template's deletion. */
export const faceTemplateDeleteForRun = (
  database: Database,
  env: Record<string, string | undefined> = process.env,
): FaceTemplateDeleteDeps => {
  const client = rekognitionFromEnv(database, env);
  const deps = faceTemplateDeleteFromProcess(env);
  return client ? { ...deps, vendor: awsLivenessVendor(client) } : deps;
};

/**
 * media.process: the placeholder transcoder and moderator (GAP-MOD04-15) with the AWS face matcher
 * when it is configured.
 */
export const mediaProvidersForRun = (
  database: Database,
  env: Record<string, string | undefined> = process.env,
): MediaProviders => {
  const providers = placeholderProvidersFromProcess(env);
  return {
    ...providers,
    faceMatcher: faceMatcherForRun(database, () => providers.faceMatcher, env),
  };
};

/** liveness.template's re-match: the same face matcher as media.process. */
export const faceMatcherForMediaRun = (
  database: Database,
  env: Record<string, string | undefined> = process.env,
): FaceMatcher => mediaProvidersForRun(database, env).faceMatcher;

/** erasure.run (P-1363, GAP-MOD06-38): the deletion and field cipher for a FaceId kept on a session. */
export const keptFacesForRun = (
  database: Database,
  env: Record<string, string | undefined> = process.env,
): KeptFaces => ({ vendor: livenessVendorForRun(database, env), cipher: fieldCipherFromEnv(env) });

/** faces.reconcile (P-1368, TRX-1143): the Rekognition client and field cipher for one run. */
export const faceReconcileForRun = (
  database: Database,
  env: Record<string, string | undefined> = process.env,
): FaceReconcileDeps => ({
  client: rekognitionFromEnv(database, env),
  cipher: fieldCipherFromEnv(env),
});
