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

# P-1131: the token reaches the billing web app's host too (it forwards nothing), never the
# console's. Was "on_reaches_the_site_host_only".
run "on_reaches_the_site_and_web_hosts_only" {
  command = plan

  variables {
    access_header_check_token = true
  }

  assert {
    condition     = length(module.access_site) == 1 && module.access_site[0].has_service_token
    error_message = "With the switch on, the site application exists and has the token."
  }
  assert {
    condition = length(setsymmetricdifference(
      module.access_site[0].destinations,
      ["staging.example.org/*", "app.staging.example.org/*"],
    )) == 0
    error_message = "The token's application lists the website's and the web app's custom hosts, every path, and nothing else (not the bare hosts the shared one lists until the switch completes)."
  }
  assert {
    condition     = !contains(local.shared_access_hosts, "staging.example.org") && !contains(local.shared_access_hosts, "app.staging.example.org")
    error_message = "The website's and the web app's hosts have left the shared application."
  }
  assert {
    condition     = !contains(module.access_site[0].destinations, "admin.staging.example.org/*") && !contains(module.access_site[0].destinations, "admin.staging.example.org")
    error_message = "The token never reaches the console's host."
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

run "on_without_a_web_host_reaches_the_site_only" {
  command = plan

  variables {
    access_header_check_token = true
    pages_hosts = {
      site  = { hostname = "staging.example.org" }
      admin = { hostname = "admin.staging.example.org" }
    }
  }

  assert {
    condition     = tolist(module.access_site[0].destinations) == tolist(["staging.example.org/*"])
    error_message = "Without a web host the token's application lists the website's host alone."
  }
}
