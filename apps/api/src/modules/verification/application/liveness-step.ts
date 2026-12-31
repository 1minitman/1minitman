import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import type { LivenessStore, LivenessTracking, LivenessVendor } from './liveness-ports';

// MOD-06-API-04 (P-0414, TRX-232): B5, the Black Badge face check (MOD-06 plan §4.1, rules 7, 8,
// 9 and 19). The session needs a current biometric consent, an accepted main photo and a try
// left (`badge.liveness_attempts`); after the last try the member may ask for manual review. The
// result is fetched from the vendor server to server; a result the client reports is never used.
// No template, video or vendor credential is stored or returned; the worker keeps the template
// (P-0423, TRX-199).

/** Seeded `badge.liveness_attempts`; the `attempt_no` CHECK allows at most 3. */
export const DEFAULT_LIVENESS_ATTEMPTS = 3;
export const MAX_LIVENESS_ATTEMPTS = 3;

export const livenessAttempts = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1
    ? Math.min(value, MAX_LIVENESS_ATTEMPTS)
    : DEFAULT_LIVENESS_ATTEMPTS;

export interface LivenessStepDeps {
  store: LivenessStore;
  vendor: LivenessVendor;
  tracking: LivenessTracking;
  /**
   * P-1362 (TRX-1137): seals a passed session's FaceId for `liveness_sessions.vendor_face_ref_enc`
   * (field cipher, bound to that column and the session id). Absent (no field key) or failing, the
   * face counts as not indexed: the check goes to manual review, never passes.
   */
  sealFace?: (sessionId: string, faceId: string) => Promise<Uint8Array>;
  /** P-1362: where a face that could be neither deleted nor recorded is reported. */
  logger?: Pick<Logger, 'error'>;
}

/** The sealed column's label for the field cipher; the worker opens it with the same label. */
export const LIVENESS_FACE_REF_COLUMN = 'liveness_sessions.vendor_face_ref_enc';

export const createLivenessStep = ({
  store,
  vendor,
  tracking,
  sealFace,
  logger,
}: LivenessStepDeps) => {
  /**
   * P-1362: a FaceId indexed but not recorded is deleted at AWS at once; if that fails it is
   * recorded on the session for the worker to delete (one alert while it cannot). If even that
   * fails (the database is down), only the session id is logged, never the FaceId; P-1368's daily
   * reconcile of the collection removes any face nobody recorded.
   */
  const discard = async (memberId: string, sessionId: string, faceId: string) => {
    try {
      if (!vendor.discardFace) throw new Error('no face deletion');
      await vendor.discardFace(faceId);
      return;
    } catch {
      // Recorded below for the worker.
    }
    try {
      await store.inTransaction(memberId, (tx) => tx.recordFaceOrphan(sessionId, faceId));
    } catch {
      logger?.error('possible unrecorded face', { session_id: sessionId });
    }
  };

  /** The checks of a new session, inside the member's transaction. */
  const gate = async (
    memberId: string,
    badgeContext: unknown,
    tx: Parameters<Parameters<LivenessStore['inTransaction']>[1]>[0],
  ) => {
    const application = await tracking.ensureDraft(tx.tx, memberId, badgeContext);
    if (!(await tx.biometricConsent())) throw new ProblemError('consent_missing');
    if (!(await tracking.mainPhotoAccepted(tx.tx, memberId))) {
      throw new ProblemError('main_photo_required');
    }
    const max = livenessAttempts(await tx.config('badge.liveness_attempts'));
    const used = await tx.triesUsed(application?.id ?? null);
    // Rule 8: no try left; the client offers manual review.
    if (used >= max) throw new ProblemError('locked');
    return { applicationId: application?.id ?? null, attemptNo: used + 1, max };
  };

  return {
    async startSession(memberId: string, input: { badgeContext?: unknown }) {
      await store.inTransaction(memberId, (tx) => gate(memberId, input.badgeContext, tx));
      const opened = await vendor.createSession({ memberId });
      // Checked again with the row: a session opened meanwhile takes this try.
      const gated = await store.inTransaction(memberId, async (tx) => {
        const again = await gate(memberId, input.badgeContext, tx);
        await tx.insertSession({
          vendor: vendor.name,
          vendorSessionId: opened.vendorSessionId,
          attemptNo: again.attemptNo,
          applicationId: again.applicationId,
        });
        return again;
      });
      return {
        session_id: opened.vendorSessionId,
        client: opened.client,
        tries_left: gated.max - gated.attemptNo,
      };
    },

    async result(memberId: string, input: { sessionId: string } | { manualReview: true }) {
      if ('manualReview' in input) {
        return store.inTransaction(memberId, async (tx) => {
          const application = await tracking.ensureDraft(tx.tx, memberId);
          const max = livenessAttempts(await tx.config('badge.liveness_attempts'));
          const used = await tx.triesUsed(application?.id ?? null);
          const latest = await tx.latestSession(application?.id ?? null);
          // Offered only after the last try (rule 8).
          if (used < max || !latest) throw new ProblemError('illegal_state');
          if (!latest.sentToManualReview) {
            await tx.sendToManualReview(latest.id);
            await tx.record({
              kind: 'manual_review',
              result: 'pending',
              vendor: latest.vendor,
              vendorRef: latest.vendorSessionId,
              attemptNo: latest.attemptNo,
              score: null,
              applicationId: application?.id ?? null,
            });
          }
          return {
            result: 'review' as const,
            tries_left: 0,
            application: await tracking.readApplicationView(tx.tx, memberId),
          };
        });
      }
      // The session must be the member's own before the vendor is asked anything.
      const known = await store.inTransaction(memberId, (tx) => tx.session(input.sessionId));
      if (!known) throw new ProblemError('not_found');
      let fetched =
        known.status === 'pending'
          ? await vendor.fetchResult({ vendorSessionId: input.sessionId })
          : null;
      // Still running at the vendor: retry shortly (TRX-232; 502 stays for a vendor failure).
      if (fetched?.result === 'pending') {
        throw new ProblemError('illegal_state', { cause: 'vendor_pending' });
      }
      // P-1362 (TRX-1137): a pass's face is indexed now, while AWS still has the image, by the one
      // request holding the session's claim (another answers as still running and retries). The
      // FaceId is sealed before the transaction (sealing may call KMS). A face that cannot be
      // indexed or sealed turns the pass into a review (coordinator, 31 Dec 2026).
      let faceId: string | null = null;
      let sealed: Uint8Array | null = null;
      let faceFailed = false;
      if (fetched?.result === 'pass' && fetched.indexFace) {
        const claimed = await store.inTransaction(memberId, (tx) => tx.claimFace(known.id));
        if (!claimed) throw new ProblemError('illegal_state', { cause: 'vendor_pending' });
        faceId = await fetched.indexFace();
        if (faceId && sealFace) sealed = await sealFace(known.id, faceId).catch(() => null);
        if (!sealed) {
          fetched = { ...fetched, result: 'review' };
          faceFailed = true;
        }
      }
      let kept = false;
      try {
        const answer = await store.inTransaction(memberId, async (tx) => {
          let keeps = false;
          const session = await tx.session(input.sessionId);
          if (!session) throw new ProblemError('not_found');
          const application = await tracking.ensureDraft(tx.tx, memberId);
          const max = livenessAttempts(await tx.config('badge.liveness_attempts'));
          // Safe to repeat: a completed session answers its stored result.
          let result = session.status as 'pass' | 'fail' | 'review' | 'pending' | 'expired';
          if (session.status === 'pending' && fetched && fetched.result !== 'pending') {
            result = fetched.result;
            await tx.complete(session.id, fetched.result);
            await tx.record({
              kind: 'liveness',
              result: fetched.result,
              vendor: session.vendor,
              vendorRef: session.vendorSessionId,
              attemptNo: session.attemptNo,
              score: fetched.confidence,
              applicationId: application?.id ?? null,
            });
            if (sealed && fetched.result === 'pass') {
              await tx.recordFace(session.id, sealed);
              keeps = true;
            }
            if (faceFailed) {
              await tx.recordFaceFailed(session.id);
              await tx.sendToManualReview(session.id);
            }
            if (fetched.result === 'pass')
              await tracking.markStepDone(tx.tx, memberId, 'face_check');
          }
          if (result === 'pending' || result === 'expired') throw new ProblemError('illegal_state');
          const used = await tx.triesUsed(application?.id ?? null);
          return {
            keeps,
            view: {
              result,
              tries_left: Math.max(0, max - used),
              application: await tracking.readApplicationView(tx.tx, memberId),
            },
          };
        });
        kept = answer.keeps;
        return answer.view;
      } finally {
        // Indexed at AWS but not recorded (no seal, the transaction failed, or the session was
        // already completed): the face must not stay in the collection (review of #1295).
        if (faceId && !kept) await discard(memberId, known.id, faceId);
      }
    },
  };
};

export type LivenessStep = ReturnType<typeof createLivenessStep>;
