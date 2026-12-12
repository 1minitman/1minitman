# Plan-level tests of the location echo (P-0340) with every provider mocked: no account, no
# credentials, no state, nothing created. Run from this folder:
#   terraform init -backend=false && terraform test
# They hold that the echo is off by default, that it only ever lands on the staging website host
# behind that host's own Access application, and that it is refused otherwise.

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

  variables {
    access_header_check_token = true
  }

  assert {
    condition     = length(cloudflare_workers_script.location_echo) == 0 && length(cloudflare_workers_route.location_echo) == 0
    error_message = "Without the switch there is no echo Worker and no route."
  }
}

run "on_lands_only_on_the_staging_site_host" {
  command = plan

  variables {
    access_header_check_token = true
    location_echo_edge        = true
  }

  assert {
    condition     = cloudflare_workers_route.location_echo[0].pattern == "staging.example.org/__edge-location"
    error_message = "The echo's route is the staging website host's /__edge-location and nothing else."
  }
  assert {
    condition     = cloudflare_workers_script.location_echo[0].script_name == "1minitman-staging-location-echo"
    error_message = "The script is named for staging."
  }
  assert {
    condition     = contains(module.access_site[0].destinations, "staging.example.org/*")
    error_message = "The website host's own Access application covers the echo's path."
  }
}

run "refused_without_its_own_access" {
  command = plan

  variables {
    location_echo_edge = true
  }

  expect_failures = [var.location_echo_edge]
}

run "refused_when_the_site_is_in_another_zone" {
  command = plan

  variables {
    access_header_check_token = true
    location_echo_edge        = true
    pages_hosts = {
      site  = { hostname = "staging.other.example", zone_name = "other.example" }
      admin = { hostname = "admin.staging.example.org" }
      web   = { hostname = "app.staging.example.org" }
    }
  }

  expect_failures = [cloudflare_workers_route.location_echo]
}
