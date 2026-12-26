import { MEDIA_PROCESS_JOB, MEDIA_UPLOAD_KINDS, type MediaUploadKind } from '@1minitman/contracts';
import {
  isVerified,
  limitOf,
  MEDIA_CAP_KEYS,
  mediaCapUpsell,
  roleAtLeast,
  type EntitlementResolver,
  type MemberRole,
} from '@1minitman/entitlements';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import {
  DEFAULT_UPLOAD_URL_SECONDS,
  verifyUpload,
  type ObjectStorage,
} from '../../../platform/storage';
import {
  isSlotted,
  MAX_SLOTS,
  limitsOfKind,
  hasSignature,
  matchesSignature,
  pdfEvidenceRefused,
  parseUploadLimits,
  planMain,
  planOrder,
  sameOrder,
  slotsOf,
  urlTtlSeconds,
  wholeNumber,
  type SlotKind,
  type UploadLimits,
} from '../domain/media';
import type {
  MediaAssetRow,
  MediaJobQueue,
  MediaSlotRow,
  MediaStore,
  MediaTx,
  StrengthPlan,
} from './ports';
import { strengthPlanOf } from './profile';
import { MEDIA_STEPS } from '../domain/upgrade-steps';

// The member's media (MOD-04-API-04, P-0387; MOD-04 plan §4.1, §4.3 rules 6–13; TRX-204).
// Uploads land in quarantine (rule 8) and nothing here serves them: only the processed variants
// of MOD-04-WRK-01 are ever served.

const SECOND_MS = 1000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** The values seeded for these keys [SQL `remote_config`] (plan §3.1), when one is not set. */
const SEEDED = { undoSeconds: 10, softDeleteDays: 30, reviewSlaHours: 24 } as const;

export interface MediaServiceDeps {
  store: MediaStore;
  storage: Pick<ObjectStorage, 'presignUpload' | 'head' | 'digest' | 'delete'>;
  entitlements: EntitlementResolver;
  queue: MediaJobQueue;
  logger: Logger;
  now?: () => Date;
  /** `APP_ENV`: in production PDF evidence is refused until GAP-MOD04-43 closes. */
  appEnv?: string;
}

export interface UploadRequest {
  kind: MediaUploadKind;
  mime_type: string;
  bytes: number;
  sha256: string;
  /** P4, GD4 (P-0886): the plan the member is upgrading to. */
  upgrade_plan?: 'premium' | 'gold' | undefined;
}

/** The role that holds each plan (`CLASSIC` Premium, `SUPER` Gold). */
const PLAN_ROLE: Record<'premium' | 'gold', MemberRole> = { premium: 'CLASSIC', gold: 'SUPER' };

export interface UploadGrant {
  media_id: string;
  url: string;
  headers: Record<string, string>;
  expires_at: string;
}

export interface AssetState {
  media_id: string;
  kind: MediaUploadKind;
  status: string;
  face_match: string;
  moderation_status: string;
  slot: MediaSlotRow | null;
}

const mismatch = (cause: 'missing' | 'size_mismatch' | 'type_mismatch' | 'hash_mismatch') =>
  new ProblemError('upload_mismatch', { cause });

const limitsOf = async (tx: MediaTx): Promise<UploadLimits & { ttlSeconds: number }> => {
  const [types, sizes, ttl] = await Promise.all([
    tx.config('media.upload.mime_types'),
    tx.config('media.upload.max_bytes'),
    tx.config('media.upload.url_ttl_seconds'),
  ]);
  const limits = parseUploadLimits(types, sizes);
  if (!limits) {
    throw new ProblemError(
      'dependency_unavailable',
      { detail: 'upload limits are not set' },
      { expected: true },
    );
  }
  return { ...limits, ttlSeconds: urlTtlSeconds(ttl, DEFAULT_UPLOAD_URL_SECONDS) };
};

const slotOf = (slots: readonly MediaSlotRow[], mediaId: string) =>
  slots.find((slot) => slot.media_id === mediaId) ?? null;

export const createMediaService = (deps: MediaServiceDeps) => {
  const now = deps.now ?? (() => new Date());

  /** The member's role and cap for a slotted kind (null cap: unlimited, held at 20 slots). */
  const capOf = async (memberId: string, kind: SlotKind) => {
    const resolved = await deps.entitlements.resolve(memberId);
    if (!resolved) throw new ProblemError('not_found');
    const key = MEDIA_CAP_KEYS[kind];
    return {
      key,
      cap: Math.min(limitOf(resolved.entitlements, key), MAX_SLOTS),
      upsell: mediaCapUpsell(resolved.role),
      role: resolved.role,
    };
  };

  /**
   * P4, GD4 (P-0886, TRX-661; TRX-068): an upgrade flow is honoured for a verified member below the
   * plan named, for a photo or clip; otherwise the member's own cap applies (rule 6).
   */
  const flowOf = (
    cap: Awaited<ReturnType<typeof capOf>> | null,
    plan: UploadRequest['upgrade_plan'],
  ): 'premium' | 'gold' | null =>
    cap && plan && isVerified(cap.role) && !roleAtLeast(cap.role, PLAN_ROLE[plan]) ? plan : null;

  /** The cap for an honoured flow: the target plan's, never below the member's own. */
  const flowCap = async (
    tx: MediaTx,
    cap: Awaited<ReturnType<typeof capOf>>,
    plan: 'premium' | 'gold',
  ) => {
    const target = await tx.roleLimit(PLAN_ROLE[plan], cap.key);
    if (target === undefined) return cap;
    const limit = target === null ? MAX_SLOTS : Math.min(target, MAX_SLOTS);
    return { ...cap, cap: Math.max(cap.cap, limit) };
  };

  /** Rule 6: refused at the cap with the upsell target (1MM-STD-13 §5.1). */
  const checkCap = async (tx: MediaTx, kind: SlotKind, cap: Awaited<ReturnType<typeof capOf>>) => {
    const used = await tx.capUsed(kind);
    if (used >= cap.cap) {
      throw new ProblemError('entitlement', {
        entitlement: cap.key,
        ...(cap.upsell ? { upsell: cap.upsell } : {}),
        limit: cap.cap,
        used,
      });
    }
  };

  const planOf = (memberId: string): Promise<StrengthPlan> =>
    strengthPlanOf(deps.entitlements, memberId);

  /** `POST /v1/media/upload-url` (rules 6–8). The rate limit runs before, in the route. */
  const uploadUrl = async (memberId: string, request: UploadRequest): Promise<UploadGrant> => {
    const mimeType = request.mime_type.trim().toLowerCase();
    const cap = isSlotted(request.kind) ? await capOf(memberId, request.kind) : null;
    const { asset, ttlSeconds } = await deps.store.inTransaction(memberId, async (tx) => {
      const limits = await limitsOf(tx);
      const own = limitsOfKind(limits, request.kind);
      if (!own) {
        // P-0503, P-0803: no limit is invented for an optional kind; until it is set, 503.
        throw new ProblemError(
          'dependency_unavailable',
          {
            detail: `${request.kind} upload limits are not set`,
          },
          { expected: true },
        );
      }
      if (!own.mimeTypes.includes(mimeType)) {
        throw new ProblemError('unsupported_media_type', {
          detail: `this type is not accepted for a ${request.kind}`,
        });
      }
      // An allowed type the complete step cannot recognise would fail after the upload: refuse it
      // now (an admin added it to media.upload.mime_types without a signature; P-0518).
      if (!hasSignature(mimeType)) {
        throw new ProblemError('unsupported_media_type', {
          detail: 'this type cannot be checked yet; ask support',
        });
      }
      // GAP-MOD04-43: a PDF reaches a person only once a sanitiser cleans it; not in production yet.
      if (pdfEvidenceRefused(deps.appEnv, request.kind, mimeType)) {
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
      const maxBytes = own.maxBytes;
      if (request.bytes > maxBytes) {
        throw new ProblemError('payload_too_large', { limit: maxBytes });
      }
      // Rule 7 (P-0671, TRX-451): refused only while the newest biometric consent is a withdrawal.
      // A member with no record yet may upload: MOD-06 asks for the grant (B3) after a main photo,
      // and the worker matches a face only against a live template, which needs that grant.
      if (isSlotted(request.kind) && (await tx.biometricConsentWithdrawn())) {
        throw new ProblemError('consent_missing', {
          detail: 'photos and clips are refused while biometric consent is withdrawn',
        });
      }
      // The same file again while its upload is open: the same asset, a fresh URL.
      const pending = await tx.pendingUpload(request.kind, request.sha256);
      if (pending) {
        const same = pending.mime_type === mimeType && pending.bytes === request.bytes;
        return {
          asset: same ? pending : await tx.redeclare(pending.id, mimeType, request.bytes),
          ttlSeconds: limits.ttlSeconds,
        };
      }
      const flow = flowOf(cap, request.upgrade_plan);
      if (isSlotted(request.kind) && cap) {
        await checkCap(tx, request.kind, flow ? await flowCap(tx, cap, flow) : cap);
      }
      const inserted = await tx.insertUpload({
        kind: request.kind,
        mimeType,
        bytes: request.bytes,
        sha256: request.sha256,
        upgradePlan: flow,
      });
      return { asset: inserted, ttlSeconds: limits.ttlSeconds };
    });
    const upload = deps.storage.presignUpload(
      { key: asset.storage_key, contentType: asset.mime_type, bytes: asset.bytes },
      { expiresInSeconds: ttlSeconds },
    );
    return {
      media_id: asset.id,
      url: upload.url,
      headers: { ...upload.headers, 'Content-Length': String(asset.bytes) },
      expires_at: upload.expiresAt.toISOString(),
    };
  };

  const stateOf = (asset: MediaAssetRow, slot: MediaSlotRow | null): AssetState => ({
    media_id: asset.id,
    kind: asset.kind as MediaUploadKind,
    status: asset.status,
    face_match: asset.face_match,
    moderation_status: asset.moderation_status,
    slot,
  });

  const ownLive = async (tx: MediaTx, mediaId: string) => {
    const asset = await tx.asset(mediaId);
    if (
      !asset ||
      asset.deleted_at ||
      !(MEDIA_UPLOAD_KINDS as readonly string[]).includes(asset.kind)
    ) {
      throw new ProblemError('not_found');
    }
    return asset;
  };

  /** Drops an object that failed the hand-off check; the member uploads again. */
  const discard = async (key: string) => {
    try {
      await deps.storage.delete({ bucket: 'quarantine', key });
    } catch (error) {
      deps.logger.warn('could not delete a mismatched upload; it stays in quarantine', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /**
   * `POST /v1/media/{id}/complete`. Completing again (the asset already past quarantine) answers
   * its current state and changes nothing.
   */
  const complete = async (memberId: string, mediaId: string): Promise<AssetState> => {
    const { asset, slots, maxBytes } = await deps.store.inTransaction(memberId, async (tx) => {
      const own = await ownLive(tx, mediaId);
      const limits = own.status === 'quarantine' ? await limitsOf(tx) : null;
      return {
        asset: own,
        slots: own.status === 'quarantine' ? [] : await tx.slots(),
        maxBytes: limits ? (limitsOfKind(limits, own.kind as MediaUploadKind)?.maxBytes ?? 0) : 0,
      };
    });
    if (asset.status !== 'quarantine') return stateOf(asset, slotOf(slots, asset.id));

    // The object's metadata first: present, of the declared size and type.
    const declaration = {
      key: asset.storage_key,
      contentType: asset.mime_type,
      bytes: asset.bytes,
    };
    const check = await verifyUpload(deps.storage, declaration);
    if (!check.ok) {
      if (check.reason !== 'missing') await discard(asset.storage_key);
      throw mismatch(check.reason);
    }
    // Then its content: R2 does not document a checksum it enforces, so the API hashes the
    // stored object itself, streamed, before the asset moves on (GAP-MOD04-11).
    const digest = await deps.storage.digest(
      { bucket: 'quarantine', key: asset.storage_key },
      { maxBytes: Math.max(maxBytes, asset.bytes) },
    );
    if (digest.outcome === 'missing') throw mismatch('missing');
    if (digest.outcome === 'too_large' || digest.bytes !== asset.bytes) {
      await discard(asset.storage_key);
      throw mismatch('size_mismatch');
    }
    if (digest.sha256 !== asset.sha256) {
      await discard(asset.storage_key);
      throw mismatch('hash_mismatch');
    }
    // Every upload's first bytes must be those of its declared type, so a renamed file is refused
    // here and never reaches the transcoder or a person (GAP-MOD04-43; P-0518, TRX-304).
    if (!matchesSignature(asset.mime_type, digest.head)) {
      await discard(asset.storage_key);
      throw mismatch('type_mismatch');
    }

    const plan = isSlotted(asset.kind) ? await planOf(memberId) : null;
    // P-0886: an upload an upgrade flow took is checked against the member's own cap on append.
    const ownCap =
      asset.upgrade_plan && isSlotted(asset.kind) ? await capOf(memberId, asset.kind) : null;
    const done = await deps.store.inTransaction(memberId, async (tx) => {
      const current = await ownLive(tx, mediaId);
      // Another completion got here first: answer what it left.
      if (current.status !== 'quarantine') {
        return { advanced: false, state: stateOf(current, slotOf(await tx.slots(), mediaId)) };
      }
      await tx.markProcessing(mediaId);
      if (isSlotted(current.kind)) {
        await tx.appendSlot(mediaId, current.kind);
        // TRX-068 (P-0886): above the member's own cap, it waits hidden for the upgrade.
        if (ownCap) {
          const ofKind = (await tx.slots()).filter((slot) => slot.kind === current.kind).length;
          if (ofKind > ownCap.cap) await tx.hidePendingUpgrade(mediaId);
        }
        if (plan) await tx.recomputeStrength(plan);
        // P4 and GD4 (P-0877): a completed photo or clip completes both flows' media step.
        await tx.completeUpgradeSteps(MEDIA_STEPS);
      }
      // In the same transaction as the status change; a repeat complete never gets here.
      await deps.queue.enqueue({
        name: MEDIA_PROCESS_JOB,
        data: { media_id: mediaId },
        singletonKey: mediaId,
      });
      const slot = slotOf(await tx.slots(), mediaId);
      return { advanced: true, state: stateOf({ ...current, status: 'processing' }, slot) };
    });
    return done.state;
  };

  /** `PATCH /v1/me/media/order` (rule 11). */
  const order = async (memberId: string, ids: readonly string[]): Promise<MediaSlotRow[]> =>
    deps.store.inTransaction(memberId, async (tx) => {
      const slots = await tx.slots();
      const plan = planOrder(slots, ids);
      if (plan.outcome === 'not_the_slots') {
        throw new ProblemError('validation', {
          errors: [{ path: 'order', code: 'not_allowed', message: 'List each of your slots once' }],
        });
      }
      if (plan.outcome === 'main_moved') {
        throw new ProblemError('main_photo_required', {
          detail: 'the main photo stays first; make another photo main instead',
        });
      }
      const main = slots.find((slot) => slot.is_main)?.media_id ?? null;
      for (const kind of ['photo', 'clip'] as const) {
        if (!sameOrder(slotsOf(slots, kind), plan[kind])) {
          await tx.rewriteSlots(kind, plan[kind], kind === 'photo' ? main : null);
        }
      }
      return tx.slots();
    });

  /** `PUT /v1/me/media/main` (rule 11). */
  const setMain = async (memberId: string, mediaId: string): Promise<MediaSlotRow[]> =>
    deps.store.inTransaction(memberId, async (tx) => {
      const asset = await ownLive(tx, mediaId);
      const slots = await tx.slots();
      const slot = slotOf(slots, mediaId);
      if (asset.kind !== 'photo' || asset.status !== 'active' || !slot || slot.hidden_reason) {
        throw new ProblemError('media_not_ready', {
          detail: 'only a shown, active photo can be the main photo',
        });
      }
      if (slot.is_main) return slots;
      await tx.rewriteSlots('photo', planMain(slots, mediaId), mediaId);
      return tx.slots();
    });

  /** `DELETE /v1/me/media/{id}` (rules 11, 12). Deleting again answers the same window. */
  const remove = async (memberId: string, mediaId: string): Promise<{ undo_until: string }> => {
    const plan = await planOf(memberId);
    return deps.store.inTransaction(memberId, async (tx) => {
      const asset = await tx.asset(mediaId);
      if (!asset || !isSlotted(asset.kind)) throw new ProblemError('not_found');
      const undoSeconds = wholeNumber(
        await tx.config('media.delete_undo_seconds'),
        SEEDED.undoSeconds,
      );
      if (asset.deleted_at) {
        return {
          undo_until: new Date(asset.deleted_at.getTime() + undoSeconds * SECOND_MS).toISOString(),
        };
      }
      const slots = await tx.slots();
      const slot = slotOf(slots, mediaId);
      if (slot?.is_main) {
        throw new ProblemError('main_photo_required', {
          detail: 'make another photo main before deleting this one',
        });
      }
      const at = now();
      const days = wholeNumber(await tx.config('media.soft_delete_days'), SEEDED.softDeleteDays);
      await tx.softDelete(mediaId, at, new Date(at.getTime() + days * DAY_MS));
      if (slot) {
        await tx.removeSlot(mediaId);
        const rest = slotsOf(slots, asset.kind)
          .map((s) => s.media_id)
          .filter((id) => id !== mediaId);
        const main =
          asset.kind === 'photo' ? (slots.find((s) => s.is_main)?.media_id ?? null) : null;
        await tx.rewriteSlots(asset.kind, rest, main);
        await tx.recomputeStrength(plan);
      }
      return { undo_until: new Date(at.getTime() + undoSeconds * SECOND_MS).toISOString() };
    });
  };

  /** True when the asset held a slot before it was deleted: it got past quarantine and matched. */
  const heldSlot = (asset: MediaAssetRow) =>
    asset.status !== 'quarantine' && asset.status !== 'rejected' && asset.face_match !== 'no_match';

  /** `POST /v1/me/media/{id}/restore` (rules 6, 12). */
  const restore = async (
    memberId: string,
    mediaId: string,
  ): Promise<{ media_id: string; slot: MediaSlotRow | null }> => {
    const asset0 = await deps.store.inTransaction(memberId, (tx) => tx.asset(mediaId));
    if (!asset0 || !isSlotted(asset0.kind)) throw new ProblemError('not_found');
    const cap = await capOf(memberId, asset0.kind);
    const plan = await planOf(memberId);
    return deps.store.inTransaction(memberId, async (tx) => {
      const asset = await tx.asset(mediaId);
      if (!asset || !isSlotted(asset.kind)) throw new ProblemError('not_found');
      if (!asset.deleted_at) return { media_id: mediaId, slot: slotOf(await tx.slots(), mediaId) };
      const undoSeconds = wholeNumber(
        await tx.config('media.delete_undo_seconds'),
        SEEDED.undoSeconds,
      );
      const closes = asset.deleted_at.getTime() + undoSeconds * SECOND_MS;
      if (asset.status === 'deleted' || now().getTime() >= closes) {
        throw new ProblemError('window_closed', { until: new Date(closes).toISOString() });
      }
      await checkCap(tx, asset.kind, cap);
      await tx.restore(mediaId);
      if (heldSlot(asset)) {
        await tx.appendSlot(mediaId, asset.kind);
        await tx.recomputeStrength(plan);
      }
      return { media_id: mediaId, slot: slotOf(await tx.slots(), mediaId) };
    });
  };

  /** `POST /v1/media/{id}/review-request` (rule 10): once per asset. */
  const requestReview = async (memberId: string, mediaId: string): Promise<{ case_id: string }> =>
    deps.store.inTransaction(memberId, async (tx) => {
      const asset = await ownLive(tx, mediaId);
      if (await tx.reviewCase(mediaId)) throw new ProblemError('already_requested');
      if (asset.face_match !== 'no_match') {
        throw new ProblemError('illegal_state', {
          cause: 'no_face_mismatch',
          detail: 'a review is open only for a photo that did not match',
        });
      }
      const hours = wholeNumber(
        await tx.config('media.review_sla_hours'),
        SEEDED.reviewSlaHours,
        1,
      );
      const caseId = await tx.openReviewCase(mediaId, new Date(now().getTime() + hours * HOUR_MS));
      if (!caseId) throw new ProblemError('already_requested');
      return { case_id: caseId };
    });

  return { uploadUrl, complete, order, setMain, remove, restore, requestReview };
};

export type MediaService = ReturnType<typeof createMediaService>;

/** The default hand-off: nothing to send, the `processing` row is the job (see `MediaJobQueue`). */
export const pendingRowMediaQueue: MediaJobQueue = { enqueue: () => Promise.resolve() };
