import { WEB_UPLOAD_PURPOSES, type Environment, type WebUploadPurpose } from '@1minitman/contracts';
import { publicUploadRoute } from '@1minitman/contracts/routes';
import type { Context, MiddlewareHandler, Next } from 'hono';
import { randomBytes, randomUUID } from 'node:crypto';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import type { ObjectStorage } from '../../../platform/storage';
import { publicFormPipeline, type PublicFormDeps } from '../../public-forms';
import { formOf, pdfRefused, type WebUploadLimits } from '../domain/limits';
import type { WebUploadStore } from '../infrastructure/web-upload-store';

// `POST /public/v1/uploads` (MOD-14-API-06, P-0562; TRX-347; MOD-14 plan §4.1 line 220, rule 20;
// rulings of api-coordinator, 15 Dec 2026). The public form pipeline of the form the file is for
// runs first (the purpose names it: a safety report's evidence stays open in maintenance). Then the
// declared type (415), the PDF rule (422 in production), the size (413); a `pending` row and a
// presigned PUT into quarantine. The API never reads, serves or attaches the file: MOD-14-WRK-01
// scans it, and a form attaches only a clean one (API-07).

export interface UploadRouteDeps {
  forms: PublicFormDeps;
  appEnv: Environment;
  /** Absent when uploads are not wired (no config reader): the route answers 503. */
  limits?: () => Promise<WebUploadLimits>;
  /** Absent without storage or a database: the route answers 503 after the pipeline. */
  storage?: ObjectStorage;
  store?: WebUploadStore;
}

/** Runs `handlers` in order, as `router.use(...handlers)` would (Hono's compose, in short). */
const chain =
  (handlers: readonly MiddlewareHandler<AppEnv>[]) =>
  async (c: Context<AppEnv, string>, next: Next): Promise<Response | void> => {
    const at = async (i: number): Promise<Response | void> => {
      if (i === handlers.length) return next();
      const out = await handlers[i]!(c, () => at(i + 1).then(() => undefined));
      // A handler that answers early (a replay, a refusal) returns its Response; keep it on the
      // context, as Hono's composer does, or the handlers around it would drop it.
      if (out instanceof Response) c.res = out;
      return out ?? undefined;
    };
    return at(0);
  };

const SIGNATURE_PARAM = '&X-Amz-Signature=';

/** A UUID with version nibble 0: `randomUUID()` (v4) never makes one, so no real upload's key. */
export const decoyKeyId = () => {
  const id = randomUUID();
  return `${id.slice(0, 14)}0${id.slice(15)}`;
};

/** The presigned URL with its signature (always the last parameter) replaced by random hex. */
export const withForgedSignature = (url: string) => {
  const at = url.lastIndexOf(SIGNATURE_PARAM);
  if (at < 0) throw new Error('a presigned URL without a signature');
  const real = url.slice(at + SIGNATURE_PARAM.length);
  let forged = real;
  while (forged === real)
    forged = randomBytes(Math.ceil(real.length / 2))
      .toString('hex')
      .slice(0, real.length);
  return `${url.slice(0, at + SIGNATURE_PARAM.length)}${forged}`;
};

/**
 * The honeypot's silent answer (P-0554; coordinator, 16 Dec 2026): a real upload's 201 field for
 * field (the storage host and key layout, the request's type in the headers, the real URL
 * lifetime), but no row, a key no real upload can hold (`decoyKeyId`) and a forged signature, so
 * no PUT to the URL can succeed. The URL is never logged.
 */
const uploadDecoy =
  (deps: UploadRouteDeps, purpose: WebUploadPurpose) => async (fields: Record<string, unknown>) => {
    if (!deps.limits || !deps.storage) throw new ProblemError('dependency_unavailable');
    const limits = await deps.limits();
    const allowed = limits.mimeTypes[purpose];
    const asked = typeof fields.mime_type === 'string' ? fields.mime_type.trim().toLowerCase() : '';
    const contentType = allowed.includes(asked)
      ? asked
      : (allowed[0] ?? 'application/octet-stream');
    const bytes =
      typeof fields.bytes === 'number' && Number.isSafeInteger(fields.bytes) && fields.bytes > 0
        ? Math.min(fields.bytes, limits.maxBytes)
        : 1;
    const upload = deps.storage.presignUpload(
      { key: `web/${purpose}/${decoyKeyId()}`, contentType, bytes },
      { expiresInSeconds: limits.urlTtlSeconds },
    );
    return {
      upload_id: randomUUID(),
      url: withForgedSignature(upload.url),
      headers: upload.headers,
      expires_at: upload.expiresAt.toISOString(),
    };
  };

export const mountUploadRoute = (router: Router, deps: UploadRouteDeps) => {
  const pipelines = Object.fromEntries(
    WEB_UPLOAD_PURPOSES.map((purpose) => [
      purpose,
      chain(
        publicFormPipeline(deps.forms, formOf(purpose), {
          decoy: uploadDecoy(deps, purpose),
          decoyStatus: 201,
        }),
      ),
    ]),
  ) as Record<WebUploadPurpose, ReturnType<typeof chain>>;

  // The purpose picks the form; an unknown or missing one runs the contact form's pipeline, and
  // the route's validator refuses it after.
  router.use('/uploads', async (c, next) => {
    let purpose: unknown;
    try {
      purpose = (JSON.parse(await c.req.text()) as { purpose?: unknown }).purpose;
    } catch {
      purpose = undefined;
    }
    const pick = WEB_UPLOAD_PURPOSES.includes(purpose as WebUploadPurpose)
      ? (purpose as WebUploadPurpose)
      : 'contact_attachment';
    return pipelines[pick](c as unknown as Context<AppEnv, string>, next);
  });

  router.openapi(publicUploadRoute, async (c) => {
    const body = c.req.valid('json');
    const mimeType = body.mime_type.trim().toLowerCase();
    if (!deps.limits) throw new ProblemError('dependency_unavailable');
    const limits = await deps.limits();
    if (!limits.mimeTypes[body.purpose].includes(mimeType)) {
      throw new ProblemError('unsupported_media_type');
    }
    if (pdfRefused(deps.appEnv, body.purpose, mimeType)) {
      throw new ProblemError('validation', {
        errors: [
          {
            path: 'mime_type',
            code: 'not_allowed',
            message: 'PDF evidence is not accepted yet; send a photo of the document',
          },
        ],
      });
    }
    if (body.bytes > limits.maxBytes) throw new ProblemError('payload_too_large');
    if (!deps.storage || !deps.store) throw new ProblemError('dependency_unavailable');
    const storageKey = `web/${body.purpose}/${randomUUID()}`;
    const upload = deps.storage.presignUpload(
      { key: storageKey, contentType: mimeType, bytes: body.bytes },
      { expiresInSeconds: limits.urlTtlSeconds },
    );
    const uploadId = await deps.store.create({
      purpose: body.purpose,
      storageKey,
      mimeType,
      bytes: body.bytes,
      urlExpiresAt: upload.expiresAt,
    });
    return c.json(
      {
        upload_id: uploadId,
        url: upload.url,
        headers: upload.headers,
        expires_at: upload.expiresAt.toISOString(),
      },
      201,
    );
  });
};
