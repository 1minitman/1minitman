# Plan-level test of the translation snapshots bucket (GAP-MOD02-17, P-0341) with the provider
# mocked: no account, no credentials, no state, nothing created. Run from this folder:
#   terraform init -backend=false && terraform test
# A publish snapshot is the live catalogue: the bucket is private, in the environment's prefix and
# jurisdiction, and has no lifecycle rule that could delete it.

mock_provider "cloudflare" {}

run "snapshots_bucket_without_lifecycle" {
  command = plan

  module {
    source = "../../modules/r2_buckets"
  }

  variables {
    account_id  = "00000000000000000000000000000000"
    name_prefix = "staging-"
  }

  assert {
    condition     = cloudflare_r2_bucket.this["i18n_snapshots"].name == "staging-i18n-snapshots"
    error_message = "The snapshots bucket is staging-i18n-snapshots."
  }
  assert {
    condition     = cloudflare_r2_bucket.this["i18n_snapshots"].jurisdiction == cloudflare_r2_bucket.this["exports"].jurisdiction
    error_message = "The snapshots bucket is in the same jurisdiction as the other buckets."
  }
  assert {
    condition     = !contains(keys(cloudflare_r2_bucket_lifecycle.this), "i18n_snapshots")
    error_message = "The snapshots bucket has no lifecycle rule: it would delete a live catalogue."
  }
  assert {
    condition     = length(cloudflare_r2_bucket.this) == 7
    error_message = "Seven buckets: the five of MOD-00 §3.1, the snapshots bucket and the invoice documents bucket (P-0515)."
  }
}
