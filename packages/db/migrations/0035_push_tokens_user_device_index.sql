-- MOD-11-DB-followup-push-token-index (P-0291; GAP-MOD11-69; MOD-11 plan v1.24).
--
-- A member's tokens on one device are deleted by member and device: the older tokens when a new
-- one is registered (token rotation) and all of them when the device is forgotten (sign-out,
-- session revoke). Both must reach inactive rows too. The only index by member,
-- idx_push_tokens_user, is partial on is_active, so both deletes planned a sequential scan of
-- push_tokens (EXPLAIN with 20,000 members in P-0271).
--
-- push_tokens is empty until launch, so the index is built in the migration's transaction.

CREATE INDEX idx_push_tokens_user_device ON push_tokens (user_id, device_id);
