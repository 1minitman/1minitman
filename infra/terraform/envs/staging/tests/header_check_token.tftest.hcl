# Plan-level tests of the staging root with every provider mocked: no account, no credentials,
# no state, nothing created. Run from this folder:
#   terraform init -backend=false && terraform test
# They hold the reach of the header check's service token: the preconditions on the output
# access_header_check_expires_at and the validation of the variable access_header_check_token.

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
    site  = { hostname = "staging.example.org" }
    admin = { hostname = "admin.staging.example.org" }
    web   = { hostname = "app.staging.example.org" }
  }
}

run "off_by_default" {
  command = plan

  assert {
    condition     = length(module.access_site) == 0
    error_message = "Without the switch there is no site application and no token."
  }
  assert {
    condition     = contains(local.shared_access_hosts, "staging.example.org")
    error_message = "Without the switch the website's host stays in the shared application."
  }
  assert {
    condition     = !module.access.has_service_token
    error_message = "The shared application never has a service token."
  }
}

run "on_reaches_the_site_host_only" {
  command = plan

  variables {
    access_header_check_token = true
  }

  assert {
    condition     = length(module.access_site) == 1 && module.access_site[0].has_service_token
    error_message = "With the switch on, the site application exists and has the token."
  }
  assert {
    condition     = tolist(module.access_site[0].destinations) == tolist(["staging.example.org/*"])
    error_message = "The site application lists the website's custom host, every path, alone (not the bare host the shared one lists until the switch completes)."
  }
  assert {
    condition     = !contains(local.shared_access_hosts, "staging.example.org")
    error_message = "The website's host has left the shared application."
  }
  assert {
    condition     = contains(local.shared_access_hosts, "admin.staging.example.org") && !module.access.has_service_token
    error_message = "The console stays in the shared application, which has no token."
  }
}

run "on_without_a_site_host_is_an_error" {
  command = plan

  variables {
    access_header_check_token = true
    pages_hosts = {
      admin = { hostname = "admin.staging.example.org" }
    }
  }

  expect_failures = [var.access_header_check_token]
}

run "handover_releases_the_host_without_the_site_application" {
  command = plan

  variables {
    access_header_check_token = true
    access_site_handover      = true
  }

  assert {
    condition     = length(module.access_site) == 1 && !module.access_site[0].has_application
    error_message = "During the handover the site application is left out."
  }
  assert {
    condition     = module.access_site[0].has_service_token
    error_message = "The token and its policies stay during the handover."
  }
  assert {
    condition     = !contains(local.shared_access_hosts, "staging.example.org") && contains(local.shared_access_hosts, "admin.staging.example.org")
    error_message = "The website's host has left the shared application; the console has not."
  }
}

run "handover_without_the_token_is_an_error" {
  command = plan

  variables {
    access_site_handover = true
  }

  expect_failures = [var.access_site_handover]
}
