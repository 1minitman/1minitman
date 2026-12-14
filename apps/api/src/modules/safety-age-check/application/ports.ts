// The member's side of the age check (MOD-09-API-05, P-0502; rule 19, [OD-33]; GAP-MOD09-02,
// TRX-037, TRX-291). The member sends their own processed `evidence` upload as the ID for their
// open request; the guarded definer `submit_age_check()` (migration 0112) does the rest.

/** The request as the member sees it after sending (`AgeCheck`). */
export interface AgeCheckState {
  status: 'open' | 'passed' | 'failed' | 'expired';
  due_at: string | null;
  submitted_at: string | null;
}

export interface AgeCheckSubmitter {
  /**
   * Sends `mediaId` as the member's ID. 404 when it is not their own live evidence, 409
   * `media_not_ready` while it is processing, 409 `illegal_state` without an open request, 409
   * `already_requested` when an ID is already waiting.
   */
  submit(memberId: string, mediaId: string): Promise<AgeCheckState>;
}
