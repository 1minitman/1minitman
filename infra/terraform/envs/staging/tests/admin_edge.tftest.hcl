# Plan-level tests of the admin edge Worker with every provider mocked: no account, no
# credentials, no state, nothing created. Run from this folder:
#   terraform init -backend=false && terraform test
# They hold MOD-01-OPS-followup-admin-edge-origin-secret: the Worker carries ORIGIN_SHARED_SECRET
# as a secret binding, because the zone's Transform Rule does not reach its same-zone subrequest,
# and an admin edge without it is an error at plan rather than a Worker the origin lock refuses.

mock_provider "cloudflare" {}
mock_provider "neon" {}
mock_provider "upstash" {}
mock_provider "railway" {}

variables {
  cloudflare_account_id = "00000000000000000000000000000000"
  zone_name             = "example.org"
  api_hostname          = "api.staging.example.org"
  access_allowed_emails = ["someone@example.org"]
  pages_hosts = {
    admin = { hostname = "admin.staging.example.org" }
  }
  admin_edge_secret    = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  origin_shared_secret = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
}

run "binds_the_origin_secret" {
  command = plan

  assert {
    condition     = length(cloudflare_workers_script.admin_edge) == 1
    error_message = "With an admin host and the edge secret, the Worker is deployed."
  }
  assert {
    condition = anytrue([
      for binding in cloudflare_workers_script.admin_edge[0].bindings :
      binding.name == "ORIGIN_SHARED_SECRET" && binding.type == "secret_text"
    ])
    error_message = "The Worker holds ORIGIN_SHARED_SECRET as a secret binding."
  }
  assert {
    condition = anytrue([
      for binding in cloudflare_workers_script.admin_edge[0].bindings :
      binding.name == "ADMIN_EDGE_SECRET" && binding.type == "secret_text"
    ])
    error_message = "The edge secret binding is kept."
  }
}

run "without_the_origin_secret_is_an_error" {
  command = plan

  variables {
    origin_shared_secret = null
  }

  expect_failures = [cloudflare_workers_script.admin_edge]
}

run "a_short_origin_secret_is_refused" {
  command = plan

  variables {
    origin_shared_secret = "short"
  }

  expect_failures = [var.origin_shared_secret]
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
