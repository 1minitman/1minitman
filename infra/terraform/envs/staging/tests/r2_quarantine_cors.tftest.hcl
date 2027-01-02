# Plan-level test of the quarantine bucket's one CORS rule (P-1480, TRX-1255) with the provider
# mocked: no account, no credentials, no state, nothing created. Run from this folder:
#   terraform init -backend=false && terraform test
# The console's evidence upload (P-1479) is a browser PUT to a presigned URL: the rule allows that
# and nothing else, on that bucket only, and there is no rule at all without an origin.

mock_provider "cloudflare" {}

run "off_by_default_no_rule" {
  command = plan

  module {
    source = "../../modules/r2_buckets"
  }

  variables {
    account_id  = "00000000000000000000000000000000"
    name_prefix = "production-"
  }

  assert {
    condition     = length(cloudflare_r2_bucket_cors.quarantine_upload) == 0
    error_message = "Off by default there is no CORS rule (production until launch)."
  }
}

run "console_put_only" {
  command = plan

  module {
    source = "../../modules/r2_buckets"
  }

  variables {
    account_id                = "00000000000000000000000000000000"
    name_prefix               = "staging-"
    quarantine_upload_enabled = true
    quarantine_upload_origins = ["https://admin.staging.example.test", "https://1minitman-staging-admin.pages.dev"]
  }

  assert {
    condition     = cloudflare_r2_bucket_cors.quarantine_upload[0].bucket_name == "staging-media-quarantine"
    error_message = "The rule is on the quarantine bucket."
  }
  assert {
    condition     = length(cloudflare_r2_bucket_cors.quarantine_upload[0].rules) == 1
    error_message = "One rule."
  }
  assert {
    condition     = cloudflare_r2_bucket_cors.quarantine_upload[0].rules[0].allowed.methods == tolist(["PUT"])
    error_message = "PUT only."
  }
  assert {
    condition     = cloudflare_r2_bucket_cors.quarantine_upload[0].rules[0].allowed.headers == tolist(["content-type", "if-none-match"])
    error_message = "Only the two headers the presigned PUT carries."
  }
  assert {
    condition     = cloudflare_r2_bucket_cors.quarantine_upload[0].rules[0].allowed.origins == tolist(["https://admin.staging.example.test", "https://1minitman-staging-admin.pages.dev"])
    error_message = "Only the origins given."
  }
  assert {
    condition     = cloudflare_r2_bucket_cors.quarantine_upload[0].rules[0].expose_headers == null
    error_message = "No response header is exposed."
  }
}

run "an_origin_must_be_a_plain_https_host" {
  command = plan

  module {
    source = "../../modules/r2_buckets"
  }

  variables {
    account_id                = "00000000000000000000000000000000"
    name_prefix               = "staging-"
    quarantine_upload_enabled = true
    quarantine_upload_origins = ["https://*.pages.dev"]
  }

  expect_failures = [var.quarantine_upload_origins]
}
