# Plan-level test of the R2 bucket module with the provider mocked: no account, no credentials,
# no state, nothing created. Run from this folder:
#   terraform init -backend=false && terraform test
# The lifecycle rules must be listed in the order Cloudflare's API returns them; any other order
# leaves a permanent in-place diff on cloudflare_r2_bucket_lifecycle in every staging plan
# (MOD-00-OPS-followup-r2-lifecycle-order).

mock_provider "cloudflare" {}

run "lifecycle_rules_in_api_order" {
  command = plan

  module {
    source = "../../modules/r2_buckets"
  }

  variables {
    account_id  = "00000000000000000000000000000000"
    name_prefix = "staging-"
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
    condition     = toset(keys(cloudflare_r2_bucket_lifecycle.this)) == toset(["backups", "exports"])
    error_message = "Only the backups and exports buckets carry lifecycle rules."
  }
}
