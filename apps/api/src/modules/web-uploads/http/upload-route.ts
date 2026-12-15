import { WEB_UPLOAD_PURPOSES, type Environment, type WebUploadPurpose } from '@1minitman/contracts';
import { publicUploadRoute } from '@1minitman/contracts/routes';
import type { Context, MiddlewareHandler, Next } from 'hono';
import { randomUUID } from 'node:crypto';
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

export const mountUploadRoute = (router: Router, deps: UploadRouteDeps) => {
  const pipelines = Object.fromEntries(
    WEB_UPLOAD_PURPOSES.map((purpose) => [
      purpose,
      chain(
        publicFormPipeline(deps.forms, formOf(purpose), { decoyReference: () => randomUUID() }),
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
