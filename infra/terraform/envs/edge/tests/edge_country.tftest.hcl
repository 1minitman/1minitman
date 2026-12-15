# Plan-level test of the member caller's country header (P-0536, TRX-320) with the provider
# mocked: no account, no credentials, no state, nothing created. Run from this folder:
#   terraform init -backend=false && terraform test
# On each API host a client's X-Edge-Country is removed, then set from ip.src.country only when
# the edge has a country; the origin secret is still set on the same host.

mock_provider "cloudflare" {
  # The ruleset needs a zone id of Cloudflare's shape (32 hexadecimal characters).
  mock_data "cloudflare_zone" {
    defaults = {
      zone_id = "00000000000000000000000000000000"
    }
  }
}

variables {
  zone_name    = "example.org"
  origin_hosts = { staging = "api.staging.example.org" }
  origin_secrets = {
    staging = "0000000000000000000000000000000000000000000000000000000000000000"
  }
}

run "edge_country_from_cloudflare_only" {
  command = plan

  assert {
    condition     = length(module.edge.origin_rules) == 2
    error_message = "Two rules per API host: the origin secret (and the removal), then the edge country."
  }
  assert {
    condition     = module.edge.origin_rules[0].expression == "(http.host eq \"api.staging.example.org\")"
    error_message = "The first rule matches the API host."
  }
  assert {
    condition = module.edge.origin_rules[0].headers == {
      "X-Origin-Secret" = "set"
      "X-Edge-Country"  = "remove"
    }
    error_message = "The first rule sets the origin secret and removes any X-Edge-Country the client sent."
  }
  assert {
    condition     = module.edge.origin_rules[1].expression == "(http.host eq \"api.staging.example.org\" and ip.src.country ne \"\")"
    error_message = "The second rule runs only when the edge has a country for the address."
  }
  assert {
    condition     = module.edge.origin_rules[1].headers == { "X-Edge-Country" = "set ip.src.country" }
    error_message = "The second rule sets X-Edge-Country from Cloudflare's ip.src.country, never a static value."
  }
}

run "no_api_host_no_rules" {
  command = plan

  variables {
    origin_hosts   = {}
    origin_secrets = {}
  }

  assert {
    condition     = length(module.edge.origin_rules) == 0
    error_message = "Without an API host the late-transform ruleset is not created."
  }
}
