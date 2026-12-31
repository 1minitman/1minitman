import { sha256Hex, signRequest, type SigningCredentials } from './sigv4';

/**
 * Amazon Rekognition through its JSON API, signed with the shared SigV4 signer (P-1345, TRX-1120;
 * GAP-MOD06-19), as `kms.ts` calls KMS: no AWS SDK. The protocol is AWS's own service model
 * (botocore `rekognition/2016-06-27/service-2.json`, `metadata`): `protocol` json, `jsonVersion`
 * 1.1, `targetPrefix` `RekognitionService`, `endpointPrefix` `rekognition`, `signatureVersion`
 * v4; every operation is `POST /`.
 *
 * Used only in production, once the owner has created the AWS account, the access key and the
 * face collection (`.env.example` section 5; 1MM-ADR-0082). Without all of them nothing here is
 * called and the placeholders stand (`rekognitionConfigFromEnv` answers null).
 */

export const REKOGNITION_TARGET_PREFIX = 'RekognitionService';

/** The one timeout every AWS call uses when no reader is given (`vendors.aws.timeout_ms`). */
export const DEFAULT_REKOGNITION_TIMEOUT_MS = 5000;

export interface RekognitionConfig {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** The face collection `IndexFaces` and `SearchFacesByImage` use (`AWS_REKOGNITION_COLLECTION_ID`). */
  collectionId: string;
  /** `https://rekognition.<region>.amazonaws.com` unless given; tests point it at a fake. */
  endpoint?: string;
  /** The timeout of one call, or a reader of `vendors.aws.timeout_ms` asked on every call. */
  timeoutMs?: number | (() => Promise<number>);
  now?: () => Date;
  fetch?: typeof fetch;
}

/**
 * A call AWS refused or could not answer. Carries the HTTP status and AWS's error type only
 * (`ThrottlingException`, ...): an AWS message can quote an account id or a resource ARN.
 */
export class RekognitionError extends Error {
  override readonly name = 'RekognitionError';
  constructor(
    readonly action: string,
    readonly status: number,
    readonly type: string,
  ) {
    super(`Rekognition ${action} answered ${status} (${type})`);
  }
}

export interface RekognitionClient {
  readonly region: string;
  readonly collectionId: string;
  /** `options.timeoutMs` overrides the client's timeout for this call (P-1362: IndexFaces' own). */
  call<T>(action: string, body: object, options?: { timeoutMs?: number }): Promise<T>;
}

export const createRekognitionClient = (config: RekognitionConfig): RekognitionClient => {
  const credentials: SigningCredentials = {
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    region: config.region,
    service: 'rekognition',
  };
  const url = new URL(config.endpoint ?? `https://rekognition.${config.region}.amazonaws.com/`);
  const now = config.now ?? (() => new Date());
  const doFetch = config.fetch ?? fetch;
  const timeoutOf = async (): Promise<number> =>
    typeof config.timeoutMs === 'function'
      ? config.timeoutMs()
      : (config.timeoutMs ?? DEFAULT_REKOGNITION_TIMEOUT_MS);

  return {
    region: config.region,
    collectionId: config.collectionId,
    async call<T>(action: string, body: object, options?: { timeoutMs?: number }): Promise<T> {
      const timeoutMs = options?.timeoutMs ?? (await timeoutOf());
      const payload = JSON.stringify(body);
      const headers = signRequest(credentials, {
        method: 'POST',
        url,
        headers: {
          'content-type': 'application/x-amz-json-1.1',
          'x-amz-target': `${REKOGNITION_TARGET_PREFIX}.${action}`,
        },
        payloadHash: sha256Hex(payload),
        now: now(),
      });
      const res = await doFetch(url, {
        method: 'POST',
        headers,
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (!res.ok) {
        let type = 'unknown';
        try {
          type = String((JSON.parse(text) as { __type?: string }).__type ?? type)
            .split('#')
            .pop()!;
        } catch {
          // not JSON
        }
        throw new RekognitionError(action, res.status, type);
      }
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new RekognitionError(action, res.status, 'unreadable_body');
      }
    },
  };
};

export interface RekognitionEnv {
  APP_ENV: string;
  AWS_REGION: string;
  AWS_ACCESS_KEY_ID: string;
  AWS_SECRET_ACCESS_KEY: string;
  AWS_REKOGNITION_COLLECTION_ID: string;
}

/**
 * The Rekognition settings, or null when the face collection is not set: the owner turns the
 * AWS face check on by creating the collection. The access key alone does not, since it also
 * serves KMS (section 5). A collection without a region or a complete key is refused in
 * production (a half-configured vendor must not fall back to a stand-in there); elsewhere it
 * reads as unset.
 */
export const rekognitionConfigFromEnv = (
  env: RekognitionEnv,
  options: Pick<RekognitionConfig, 'timeoutMs' | 'endpoint' | 'fetch' | 'now'> = {},
): RekognitionConfig | null => {
  const collectionId = env.AWS_REKOGNITION_COLLECTION_ID.trim();
  if (!collectionId) return null;
  const region = env.AWS_REGION.trim();
  const accessKeyId = env.AWS_ACCESS_KEY_ID.trim();
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY.trim();
  if (!region || !accessKeyId || !secretAccessKey) {
    if (env.APP_ENV === 'production') {
      throw new RekognitionError('configure', 0, 'incomplete_settings');
    }
    return null;
  }
  return { region, accessKeyId, secretAccessKey, collectionId, ...options };
};
