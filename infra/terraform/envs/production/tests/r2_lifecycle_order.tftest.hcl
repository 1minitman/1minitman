# Plan-level test of the R2 bucket module with the provider mocked: no account, no credentials,
# no state, nothing created. Run from this folder:
#   terraform init -backend=false && terraform test
# The lifecycle rules must be listed in the order Cloudflare's API returns them; any other order
# leaves a permanent in-place diff on cloudflare_r2_bucket_lifecycle in every plan
# (MOD-00-OPS-followup-r2-lifecycle-order).
# Each rule sets one transition: rule 0 the abort transition, every later rule the delete
# transition. The module's ignore_changes names the other slot of each rule by position, so both
# the order and this shape must hold (MOD-00-OPS-followup-r2-lifecycle-empty-conditions).

mock_provider "cloudflare" {}

run "lifecycle_rules_in_api_order" {
  command = plan

  module {
    source = "../../modules/r2_buckets"
  }

  variables {
    account_id  = "00000000000000000000000000000000"
    name_prefix = "production-"
  }

  assert {
    condition = [for rule in cloudflare_r2_bucket_lifecycle.this["backups"].rules : rule.id] == [
      "abort-incomplete-multipart-7d", "expire-daily-30d", "expire-monthly-12m",
    ]
    error_message = "backups: abort-incomplete-multipart-7d, expire-daily-30d, expire-monthly-12m, as the API returns them."
  }
  assert {
    condition     = [for rule in cloudflare_r2_bucket_lifecycle.this["exports"].rules : rule.id] == ["abort-incomplete-multipart-7d", "expire-7d"]
    error_message = "exports: abort-incomplete-multipart-7d, expire-7d, as the API returns them."
  }
  assert {
    condition = alltrue(flatten([
      for bucket, lc in cloudflare_r2_bucket_lifecycle.this : [
        for i, rule in lc.rules : i == 0
        ? rule.abort_multipart_uploads_transition != null && rule.delete_objects_transition == null
        : rule.delete_objects_transition != null && rule.abort_multipart_uploads_transition == null
      ]
    ]))
    error_message = "Each rule sets one transition: the first (abort-incomplete-multipart-7d) only the abort transition, every later rule only the delete transition; the module's ignore_changes depends on it."
  }
  assert {
    condition     = alltrue([for lc in cloudflare_r2_bucket_lifecycle.this : length(lc.rules) <= 3])
    error_message = "ignore_changes in modules/r2_buckets names rules 0 to 2; a fourth rule needs its unused slot added there."
  }
  assert {
    condition     = [for rule in cloudflare_r2_bucket_lifecycle.this["invoices"].rules : rule.id] == ["abort-incomplete-multipart-7d"]
    error_message = "invoices: abort-incomplete-multipart-7d only; invoice PDFs never expire by a bucket rule (P-0515)."
  }
  assert {
    condition     = toset(keys(cloudflare_r2_bucket_lifecycle.this)) == toset(["backups", "exports", "invoices"])
    error_message = "Only the backups, exports and invoices buckets carry lifecycle rules."
  }
  assert {
    condition     = cloudflare_r2_bucket.this["invoices"].name == "production-invoice-documents"
    error_message = "The invoice documents bucket is private and prefixed like the others: production-invoice-documents."
  }
}
