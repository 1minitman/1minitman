# Zone-wide edge configuration. Cloudflare keeps one entry-point ruleset per phase per zone, so
# this module is applied once per zone (root envs/edge), never once per environment.
# IP Access Rules are not managed here: MOD-17 syncs them from `ip_access_rules` (ip_rules.sync).

resource "cloudflare_zone_setting" "this" {
  for_each = var.zone_settings

  zone_id    = var.zone_id
  setting_id = each.key
  value      = each.value
}

# Origin lock [TR §4.3], 1MM-ADR-0022 rule 1, GAP-MOD00-37 (a): the edge sets the shared secret
# that the API checks (`X-Origin-Secret`). The value is overwritten, so a client cannot supply it.
resource "cloudflare_ruleset" "origin_secret" {
  count = length(var.origin_hosts) > 0 ? 1 : 0

  zone_id     = var.zone_id
  name        = "origin-secret"
  description = "Adds X-Origin-Secret to requests for the API hosts"
  kind        = "zone"
  phase       = "http_request_late_transform"

  rules = [
    for env in sort(keys(var.origin_hosts)) : {
      description = "X-Origin-Secret for ${env}"
      expression  = "(http.host eq \"${var.origin_hosts[env]}\")"
      action      = "rewrite"
      enabled     = true
      action_parameters = {
        headers = {
          "X-Origin-Secret" = {
            operation = "set"
            value     = var.origin_secrets[env]
          }
        }
      }
    }
  ]

  lifecycle {
    precondition {
      # Only the lengths are revealed, never a value.
      condition     = nonsensitive(alltrue([for env in keys(var.origin_hosts) : length(lookup(var.origin_secrets, env, "")) >= 32]))
      error_message = "Every entry in origin_hosts needs an origin_secrets entry of at least 32 characters."
    }
  }
}

resource "cloudflare_ruleset" "waf_custom" {
  count = length(var.waf_custom_rules) > 0 ? 1 : 0

  zone_id     = var.zone_id
  name        = "waf-custom"
  description = "Zone WAF custom rules"
  kind        = "zone"
  phase       = "http_request_firewall_custom"

  rules = [
    for rule in var.waf_custom_rules : {
      description = rule.description
      expression  = rule.expression
      action      = rule.action
      enabled     = true
    }
  ]
}

# Visitor location headers (DEC-009, GAP-MOD01-32, GAP-MOD01-58; P-0340): Cloudflare's managed
# request transform "Add visitor location headers" adds cf-ipcity, cf-ipcontinent, coordinates,
# region and time zone to every proxied request in the zone; CF-IPCountry is sent without it.
# Zone-wide, so applied here once per zone. Off by default. Only the request transform is listed;
# whether a client's forged value is overwritten is what scripts/edge-location-spoof-test.mjs
# measures, and the API trusts the city only with TRUST_EDGE_CITY_HEADER (P-0316).
resource "cloudflare_managed_transforms" "this" {
  count = var.visitor_location_headers ? 1 : 0

  zone_id = var.zone_id
  managed_request_headers = [
    { id = "add_visitor_location_headers", enabled = true },
  ]
}

