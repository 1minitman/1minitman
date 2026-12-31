-- 0355 · Delete-safe keys found by P-1315's survey outside MOD-15 (P-1318; TRX-1092;
-- GAP-MOD00-100; TRX-288; coordinator, 30 Dec 2026). The same fix as 0354, 0353, 0206 and 0105.
--
-- A foreign key ON DELETE SET NULL on a column that a CHECK forbids from being null in the row's
-- state turns the referenced row's DELETE into an error, half-way. P-1315's query on a freshly
-- migrated database (every SET NULL key whose column a CHECK of the same table names) listed four
-- such keys outside MOD-15. Each was ruled on its own (coordinator, 30 Dec 2026); a fourth change
-- (4, a CASCADE key) closes the way a campaign delete went around key 3:
--
-- 1. offer_campaigns.approval_id: RESTRICT. A campaign that is not a draft names its approval
--    (offer_campaigns_check1), the approval is a record that stays (the erasure manifest keeps
--    admin_approvals with the audit log), and nothing deletes approvals.
-- 2. dm_requests.group_id: NO ACTION. A group-member request names its group (dm_requests_check2).
--    The group purge already deletes a group's group-member requests before the group
--    (GAP-MOD12-13, P-0835: delete, not detach) and keeps a group whose requests a hold covers.
--    NO ACTION is checked at the end of the statement, so the purge is unchanged, and any other
--    path that deletes a group with requests is refused (23503) rather than half-done (23514).
--    Not CASCADE: that would let a direct delete drop the requests without the purge's hold check.
-- 3. offer_codes.claim_id: RESTRICT. An issued or redeemed code names its claim
--    (offer_codes_check1), and a redemption record is not lost by deleting its claim: a claim
--    with a code cannot be deleted. Claim erasure, when it is built, clears the claim's
--    identifier and keeps the claim.
-- 4. offer_claims.campaign_id: CASCADE to RESTRICT (coordinator, 30 Dec 2026). With CASCADE,
--    deleting a campaign removed its claims and, through offer_code_pools' CASCADE, their codes in
--    the same statement, so key 3 found no code left and the redemption records went. Now a
--    campaign with any claim cannot be deleted (it is ended instead); a draft with no claims
--    still can, and its pools and their available codes go with it (that cascade is unchanged).
--
-- Not changed: moderation_cases.claimed_by, the last key the survey listed. 0105's trigger
-- (trg_cases_release_removed_claimer) turns its SET NULL into a release back to the queue, so the
-- delete already succeeds (change-set-0105.test.ts).
--
-- Run notes
--   * No data changes: every row that passes the old keys passes the new ones.
--   * The keys are added NOT VALID and validated in their own statements, so the tables are not
--     held under an exclusive lock while their rows are checked.
--   * Safe to run a second time.

-- 1 ------------------------------------------------------------------------------------------
ALTER TABLE offer_campaigns DROP CONSTRAINT IF EXISTS offer_campaigns_approval_id_fkey;
ALTER TABLE offer_campaigns ADD CONSTRAINT offer_campaigns_approval_id_fkey
  FOREIGN KEY (approval_id) REFERENCES admin_approvals(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE offer_campaigns VALIDATE CONSTRAINT offer_campaigns_approval_id_fkey;

-- 2 ------------------------------------------------------------------------------------------
ALTER TABLE dm_requests DROP CONSTRAINT IF EXISTS dm_requests_group_id_fkey;
ALTER TABLE dm_requests ADD CONSTRAINT dm_requests_group_id_fkey
  FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE NO ACTION NOT VALID;
ALTER TABLE dm_requests VALIDATE CONSTRAINT dm_requests_group_id_fkey;

-- 3 ------------------------------------------------------------------------------------------
ALTER TABLE offer_codes DROP CONSTRAINT IF EXISTS offer_codes_claim_id_fkey;
ALTER TABLE offer_codes ADD CONSTRAINT offer_codes_claim_id_fkey
  FOREIGN KEY (claim_id) REFERENCES offer_claims(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE offer_codes VALIDATE CONSTRAINT offer_codes_claim_id_fkey;

-- 4 ------------------------------------------------------------------------------------------
ALTER TABLE offer_claims DROP CONSTRAINT IF EXISTS offer_claims_campaign_id_fkey;
ALTER TABLE offer_claims ADD CONSTRAINT offer_claims_campaign_id_fkey
  FOREIGN KEY (campaign_id) REFERENCES offer_campaigns(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE offer_claims VALIDATE CONSTRAINT offer_claims_campaign_id_fkey;
