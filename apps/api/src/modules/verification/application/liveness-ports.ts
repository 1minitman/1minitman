import type { Tx } from '@1minitman/db';

// Ports of the Black Badge face check (MOD-06-API-04, P-0414). One ports file per task.

export type LivenessVendorResult = 'pass' | 'fail' | 'review' | 'pending';

/**
 * The liveness vendor, server to server (rule 9: a result reported by the client is never
 * trusted). The AWS Face Liveness adapter implements it when the owner provides credentials
 * (GAP-MOD06-19); the worker's template and deletion ports are its other halves.
 */
export interface LivenessVendor {
  readonly name: string;
  createSession(input: {
    memberId: string;
    signal?: AbortSignal;
  }): Promise<{ vendorSessionId: string; client: Record<string, string> }>;
  fetchResult(input: { vendorSessionId: string; signal?: AbortSignal }): Promise<{
    result: LivenessVendorResult;
    confidence: number | null;
    /**
     * P-1362 (TRX-1137): for a pass, a vendor that keeps the face template itself gives this to
     * index the session's face while its image still exists. It answers the FaceId, or null when
     * no face could be indexed (then the result is never `pass`). The step calls it only once it
     * holds the session's claim. Absent for a vendor with no such step (the placeholder).
     */
    indexFace?: () => Promise<string | null>;
  }>;
  /** P-1362: deletes a FaceId `indexFace` gave that was never recorded; a throw means not deleted. */
  discardFace?(faceId: string): Promise<void>;
}

export interface LivenessSessionRow {
  id: string;
  vendor: string;
  vendorSessionId: string;
  attemptNo: number;
  status: 'pending' | 'pass' | 'fail' | 'review' | 'expired';
  sentToManualReview: boolean;
}

/** The member's face-check rows inside one member transaction (bound to that member). */
export interface LivenessTx {
  tx: Tx;
  /** Rule 7: the member's latest `biometric` consent is a grant. */
  biometricConsent(): Promise<boolean>;
  /** Tries already used: the application's sessions, or the member's own outside one. */
  triesUsed(applicationId: string | null): Promise<number>;
  insertSession(input: {
    vendor: string;
    vendorSessionId: string;
    attemptNo: number;
    applicationId: string | null;
  }): Promise<void>;
  /** The member's own session by vendor id, locked; null for anyone else's. */
  session(vendorSessionId: string): Promise<LivenessSessionRow | null>;
  /** The member's latest session for the application (or outside one), locked. */
  latestSession(applicationId: string | null): Promise<LivenessSessionRow | null>;
  complete(sessionId: string, status: 'pass' | 'fail' | 'review'): Promise<void>;
  sendToManualReview(sessionId: string): Promise<void>;
  /** P-1362 (migration 0364): the sealed FaceId of the member's own passed session, once. */
  recordFace(sessionId: string, sealed: Uint8Array): Promise<void>;
  /** P-1362: no face could be indexed for the session (the worker raises one alert). */
  recordFaceFailed(sessionId: string): Promise<void>;
  /** P-1362: claims the indexing of the pending session's face; false while another holds it. */
  claimFace(sessionId: string): Promise<boolean>;
  /** P-1362: a FaceId indexed but never recorded, whose deletion failed: the worker deletes it. */
  recordFaceOrphan(sessionId: string, faceId: string): Promise<void>;
  record(input: {
    kind: 'liveness' | 'manual_review';
    result: 'pass' | 'fail' | 'review' | 'pending';
    vendor: string;
    vendorRef: string | null;
    attemptNo: number;
    score: number | null;
    applicationId: string | null;
  }): Promise<void>;
  config(key: string): Promise<unknown>;
}

export interface LivenessStore {
  inTransaction<T>(memberId: string, run: (tx: LivenessTx) => Promise<T>): Promise<T>;
}

/** MOD-06-API-02's tracking and B4 gate (#409), in the step's own member transaction. */
export interface LivenessTracking {
  ensureDraft(
    tx: Tx,
    memberId: string,
    badgeContext?: unknown,
  ): Promise<{ id: string; created: boolean } | null>;
  markStepDone(tx: Tx, memberId: string, step: 'face_check'): Promise<void>;
  readApplicationView(tx: Tx, memberId: string): Promise<unknown>;
  mainPhotoAccepted(tx: Tx, memberId: string): Promise<boolean>;
}
