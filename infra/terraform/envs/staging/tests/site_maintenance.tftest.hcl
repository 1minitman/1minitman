# Plan-level tests of the website maintenance edge (MOD-02-WEB-02b) with every provider mocked:
# no account, no credentials, no state, nothing created. Run from this folder:
#   terraform init -backend=false && terraform test
# They hold that the switch is off by default, that turning it on only adds (a script, and a
# route per listed path), and that nothing it adds touches the existing edge.

mock_provider "cloudflare" {}
mock_provider "neon" {}
mock_provider "upstash" {}
mock_provider "railway" {}

variables {
  cloudflare_account_id = "00000000000000000000000000000000"
  zone_name             = "example.org"
  api_hostname          = "api.staging.example.org"
  origin_shared_secret  = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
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
    condition     = length(cloudflare_workers_script.site_maintenance) == 0 && length(cloudflare_workers_route.site_maintenance) == 0
    error_message = "Without the switch there is no maintenance Worker and no route."
  }
}

run "paths_without_the_switch_add_nothing" {
  command = plan

  variables {
    site_maintenance_paths = { "/contact*" = "contact" }
  }

  assert {
    condition     = length(cloudflare_workers_script.site_maintenance) == 0 && length(cloudflare_workers_route.site_maintenance) == 0
    error_message = "Listing paths alone deploys nothing: the switch decides."
  }
}

run "on_with_no_paths_attaches_to_nothing" {
  command = plan

  variables {
    site_maintenance_edge = true
  }

  assert {
    condition     = length(cloudflare_workers_script.site_maintenance) == 1
    error_message = "With the switch on, the script exists."
  }
  assert {
    condition     = length(cloudflare_workers_route.site_maintenance) == 0
    error_message = "With no site form listed, the Worker has no route."
  }
  assert {
    condition     = cloudflare_workers_script.site_maintenance[0].script_name == "1minitman-staging-site-maintenance"
    error_message = "The script is named for the environment."
  }
}

run "on_routes_each_listed_path_on_the_site_host" {
  command = plan

  variables {
    site_maintenance_edge  = true
    site_maintenance_paths = { "/contact*" = "contact", "/press" = "press_enquiry" }
  }

  assert {
    condition     = toset([for route in cloudflare_workers_route.site_maintenance : route.pattern]) == toset(["staging.example.org/contact*", "staging.example.org/press"])
    error_message = "One route per listed path, on the website's custom host."
  }
  assert {
    condition     = jsondecode([for b in cloudflare_workers_script.site_maintenance[0].bindings : b.text if b.name == "FORMS"][0]) == { "staging.example.org/contact*" = "contact", "staging.example.org/press" = "press_enquiry" }
    error_message = "The Worker is told each route's form name."
  }
  assert {
    condition     = [for b in cloudflare_workers_script.site_maintenance[0].bindings : b.text if b.name == "CONFIG_URL"][0] == "https://api.staging.example.org/public/v1/config"
    error_message = "The Worker reads the API's public config."
  }
  assert {
    condition     = [for b in cloudflare_workers_script.site_maintenance[0].bindings : b.type if b.name == "ORIGIN_SHARED_SECRET"] == ["secret_text"]
    error_message = "The Worker gets the origin secret as a secret binding, to send as X-Origin-Secret (P-0280)."
  }
  assert {
    condition     = length(module.access_site) == 0 && contains(local.shared_access_hosts, "staging.example.org")
    error_message = "The maintenance edge changes nothing in Access: the site stays in the shared application."
  }
}

run "on_without_the_origin_secret_is_an_error" {
  command = plan

  variables {
    site_maintenance_edge = true
    origin_shared_secret  = null
  }

  expect_failures = [cloudflare_workers_script.site_maintenance]
}

run "on_without_a_site_host_is_an_error" {
  command = plan

  variables {
    site_maintenance_edge = true
    pages_hosts = {
      admin = { hostname = "admin.staging.example.org" }
    }
  }

  expect_failures = [var.site_maintenance_edge]
}

run "a_bad_path_is_an_error" {
  command = plan

  variables {
    site_maintenance_edge  = true
    site_maintenance_paths = { "contact" = "contact", "/a*b" = "Contact" }
  }

  expect_failures = [var.site_maintenance_paths]
}
