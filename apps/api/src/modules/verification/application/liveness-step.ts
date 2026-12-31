import { ProblemError } from '../../../platform/errors';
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
}

/** The sealed column's label for the field cipher; the worker opens it with the same label. */
export const LIVENESS_FACE_REF_COLUMN = 'liveness_sessions.vendor_face_ref_enc';

export const createLivenessStep = ({ store, vendor, tracking, sealFace }: LivenessStepDeps) => {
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
      // P-1362: the FaceId is sealed before the transaction (sealing may call KMS). A face that
      // cannot be kept turns the pass into a review (coordinator, 31 Dec 2026).
      let sealed: Uint8Array | null = null;
      if (fetched?.face?.faceId) {
        sealed = sealFace ? await sealFace(known.id, fetched.face.faceId).catch(() => null) : null;
        if (!sealed) fetched = { ...fetched, result: 'review', face: { faceId: null } };
      }
      const faceFailed = fetched?.face?.faceId === null;
      // Still running at the vendor: retry shortly (TRX-232; 502 stays for a vendor failure).
      if (fetched?.result === 'pending') {
        throw new ProblemError('illegal_state', { cause: 'vendor_pending' });
      }
      return store.inTransaction(memberId, async (tx) => {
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
          if (sealed && fetched.result === 'pass') await tx.recordFace(session.id, sealed);
          if (faceFailed) {
            await tx.recordFaceFailed(session.id);
            await tx.sendToManualReview(session.id);
          }
          if (fetched.result === 'pass') await tracking.markStepDone(tx.tx, memberId, 'face_check');
        }
        if (result === 'pending' || result === 'expired') throw new ProblemError('illegal_state');
        const used = await tx.triesUsed(application?.id ?? null);
        return {
          result,
          tries_left: Math.max(0, max - used),
          application: await tracking.readApplicationView(tx.tx, memberId),
        };
      });
    },
  };
};

export type LivenessStep = ReturnType<typeof createLivenessStep>;
