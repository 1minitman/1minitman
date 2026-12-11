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

# Staff mail routing (MOD-01-OPS-followup-staff-mail-routing, P-0342; GAP-MOD01-55): one staff
# address on a subdomain of the zone, forwarded by Cloudflare Email Routing to a destination the
# owner gives (never in the repository). A subdomain, never the zone itself, so the zone's own MX
# records are left alone. Off while staff_mail_subdomain is empty. Cloudflare mails the
# destination a verification link; nothing is forwarded until it is clicked.
locals {
  staff_mail         = var.staff_mail_subdomain != ""
  staff_mail_address = "${var.staff_mail_local_part}@${var.staff_mail_subdomain}"
}

resource "cloudflare_email_routing_dns" "staff" {
  count = local.staff_mail ? 1 : 0

  zone_id = var.zone_id
  name    = var.staff_mail_subdomain
}

resource "cloudflare_email_routing_address" "staff" {
  count = local.staff_mail ? 1 : 0

  account_id = var.account_id
  email      = var.staff_mail_destination

  lifecycle {
    precondition {
      condition     = var.account_id != null && var.staff_mail_destination != null
      error_message = "Staff mail routing needs the account id and staff_mail_destination (TF_VAR_staff_mail_destination or the git-ignored terraform.tfvars)."
    }
  }
}

resource "cloudflare_email_routing_rule" "staff" {
  count = local.staff_mail ? 1 : 0

  zone_id = var.zone_id
  name    = "Staff test mailbox (GAP-MOD01-55)"
  enabled = true
  matchers = [
    { type = "literal", field = "to", value = local.staff_mail_address },
  ]
  actions = [
    { type = "forward", value = [cloudflare_email_routing_address.staff[0].email] },
  ]

  depends_on = [cloudflare_email_routing_dns.staff]
}

