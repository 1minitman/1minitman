# Plan-level tests of the production admin edge Worker with every provider mocked: no account,
# no credentials, no state, nothing created. Run from this folder:
#   terraform init -backend=false && terraform test
# They hold the admin edge's preconditions in production: the Worker carries
# ORIGIN_SHARED_SECRET as a secret binding, and its route exists only with the console host in
# the API's zone (owner decision D2), as on staging.

mock_provider "cloudflare" {}
mock_provider "neon" {}
mock_provider "upstash" {}
mock_provider "railway" {}

variables {
  cloudflare_account_id          = "00000000000000000000000000000000"
  zone_name                      = "example.org"
  api_hostname                   = "api.example.org"
  bucket_prefix                  = "production-"
  neon_history_retention_seconds = 604800
  origin_check_subdomain         = "example-production-origin"
  aws_region                     = "eu-west-1"
  kms_key_arn                    = "arn:aws:kms:eu-west-1:000000000000:key/00000000-0000-0000-0000-000000000000"
  pages_hosts = {
    site  = { hostname = "example.org" }
    admin = { hostname = "admin.example.org" }
    web   = { hostname = "app.example.org" }
  }
  admin_edge_secret    = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  origin_shared_secret = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
}

run "the_precondition_holds_with_the_console_in_the_api_zone" {
  command = plan

  assert {
    condition     = length(cloudflare_workers_script.admin_edge) == 1 && length(cloudflare_workers_route.admin_edge) == 1
    error_message = "With the console host in zone_name and both secrets, the Worker and its route are planned."
  }
  assert {
    condition     = cloudflare_workers_route.admin_edge[0].pattern == "admin.example.org/admin/v1*"
    error_message = "The route is the console host's /admin/v1*."
  }
  assert {
    condition     = cloudflare_workers_script.admin_edge[0].script_name == "1minitman-production-admin-edge"
    error_message = "The script is named for production."
  }
  assert {
    condition = anytrue([
      for binding in cloudflare_workers_script.admin_edge[0].bindings :
      binding.name == "ORIGIN_SHARED_SECRET" && binding.type == "secret_text"
    ])
    error_message = "The Worker holds ORIGIN_SHARED_SECRET as a secret binding."
  }
}

run "console_in_another_zone_is_an_error" {
  command = plan

  variables {
    pages_hosts = {
      site  = { hostname = "example.org" }
      admin = { hostname = "admin.console.example", zone_name = "console.example" }
      web   = { hostname = "app.example.org" }
    }
  }

  expect_failures = [cloudflare_workers_route.admin_edge]
}

run "without_the_origin_secret_is_an_error" {
  command = plan

  variables {
    origin_shared_secret = null
  }

  expect_failures = [cloudflare_workers_script.admin_edge]
}

run "no_admin_edge_needs_no_origin_secret" {
  command = plan

  variables {
    admin_edge_secret    = null
    origin_shared_secret = null
  }

  assert {
    condition     = length(cloudflare_workers_script.admin_edge) == 0
    error_message = "Without the edge secret there is no Worker, and no origin secret is asked for."
  }
}
