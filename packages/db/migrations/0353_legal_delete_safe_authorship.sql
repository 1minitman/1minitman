-- 0353 · MOD-16 delete-safe authorship on the legal tables (P-1287; TRX-1061; GAP-MOD16-12;
-- TRX-288; coordinator, 30 Dec 2026). The same fix as 0206 made for MOD-14 and 0105 for MOD-09.
--
-- A foreign key ON DELETE SET NULL on a column that a CHECK forbids from being null in the row's
-- state turns the referenced row's DELETE into an error, half-way. TRX-288's rule: RESTRICT where
-- the referenced row is a record that must stay. Three keys from the legal tables to admin_users:
--
-- 1. legal_documents.approved_by. `ck_legal_documents_wf_approved` requires an approver on an
--    approved or scheduled document; a published one keeps it too (the workflow refuses to
--    publish without one). Who approved a legal text stays attributable.
-- 2. legal_documents.native_reviewed_by. `ck_legal_documents_wf_native` pairs it with
--    native_reviewed_at: a pcm or fr text names its native-speaker reviewer.
-- 3. legal_holds.released_by. `CHECK ((released_at IS NULL) = (released_by IS NULL))`: a released
--    hold names who released it, for the legal-hold audit.
--
-- RESTRICT for all three: an admin who acted is deactivated, not deleted (TRX-285, 0105 §3;
-- MOD-01). `legal_holds.requested_by` already refuses the delete (NO ACTION); `published_by` and
-- `updated_by` carry no CHECK and stay SET NULL.
--
-- Run notes
--   * No data changes: every row that passes the old keys passes the new ones.
--   * The keys are added NOT VALID and validated in their own statements, so the tables are not
--     held under an exclusive lock while their rows are checked.
--   * Safe to run a second time.

-- 1 ------------------------------------------------------------------------------------------
ALTER TABLE legal_documents DROP CONSTRAINT IF EXISTS legal_documents_approved_by_fkey;
ALTER TABLE legal_documents ADD CONSTRAINT legal_documents_approved_by_fkey
  FOREIGN KEY (approved_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE legal_documents VALIDATE CONSTRAINT legal_documents_approved_by_fkey;

-- 2 ------------------------------------------------------------------------------------------
ALTER TABLE legal_documents DROP CONSTRAINT IF EXISTS legal_documents_native_reviewed_by_fkey;
ALTER TABLE legal_documents ADD CONSTRAINT legal_documents_native_reviewed_by_fkey
  FOREIGN KEY (native_reviewed_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE legal_documents VALIDATE CONSTRAINT legal_documents_native_reviewed_by_fkey;

-- 3 ------------------------------------------------------------------------------------------
ALTER TABLE legal_holds DROP CONSTRAINT IF EXISTS legal_holds_released_by_fkey;
ALTER TABLE legal_holds ADD CONSTRAINT legal_holds_released_by_fkey
  FOREIGN KEY (released_by) REFERENCES admin_users(id) ON DELETE RESTRICT NOT VALID;
ALTER TABLE legal_holds VALIDATE CONSTRAINT legal_holds_released_by_fkey;
