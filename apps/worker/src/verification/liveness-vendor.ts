// The worker's half of the liveness vendor (MOD-06-API-06, P-0416; MOD-06-WRK-02, P-0419):
// deleting at the vendor. The API's LivenessVendor (MOD-06-API-04) starts sessions and fetches
// results; the worker's LivenessTemplateSource (P-0423) fetches templates; this port deletes. One
// vendor adapter implements all three later (agreed with mobile-agent, 12 Dec 2026).

export interface LivenessVendorDeletion {
  readonly name: string;
  /** Deletes a member's face template. Already gone counts as success; a throw means retry. */
  deleteTemplate(input: {
    vendor: string;
    templateRef: Uint8Array;
    signal?: AbortSignal;
  }): Promise<void>;
  /** Deletes a liveness session's video. Already gone counts as success; a throw means retry. */
  deleteSessionVideo(input: {
    vendor: string;
    vendorSessionId: string;
    signal?: AbortSignal;
  }): Promise<void>;
}

export class LivenessVendorUnavailableError extends Error {
  constructor() {
    super('the liveness vendor is not configured');
    this.name = 'LivenessVendorUnavailableError';
  }
}

/**
 * GAP-MOD06-23 (PLACEHOLDER): no AWS adapter yet. In `local` and `test` every deletion succeeds, so
 * the jobs can be exercised end to end; anywhere else every call throws, so nothing is ever
 * recorded as deleted at the vendor when it was not.
 */
export const placeholderLivenessVendor = (appEnv: string): LivenessVendorDeletion => {
  const pretend = appEnv === 'local' || appEnv === 'test';
  const call = (): Promise<void> =>
    pretend ? Promise.resolve() : Promise.reject(new LivenessVendorUnavailableError());
  return { name: 'placeholder', deleteTemplate: call, deleteSessionVideo: call };
};
