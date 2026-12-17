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
#
# The member caller's country (MOD-17-OPS-followup-member-edge-country, P-0536, TRX-320): on the
# same API hosts (this phase holds one ruleset per zone, so the rules live here) the first rule
# also removes any `X-Edge-Country` the client sent, and a second rule sets it from
# `ip.src.country`, which Cloudflare derives at its edge, only when the edge has a country. So the
# header reaching the origin is Cloudflare's or absent, never the client's, as the admin edge
# Worker does for `X-Admin-Edge-Country` (TRX-185). The API reads it only with a matched origin
# secret (a later task, GAP-MOD10-97).
resource "cloudflare_ruleset" "origin_secret" {
  count = length(var.origin_hosts) > 0 ? 1 : 0

  zone_id     = var.zone_id
  name        = "origin-secret"
  description = "Adds X-Origin-Secret and the edge's X-Edge-Country to requests for the API hosts"
  kind        = "zone"
  phase       = "http_request_late_transform"

  rules = flatten([
    for env in sort(keys(var.origin_hosts)) : [
      {
        description = "X-Origin-Secret for ${env}; a client's X-Edge-Country removed"
        expression  = "(http.host eq \"${var.origin_hosts[env]}\")"
        action      = "rewrite"
        enabled     = true
        action_parameters = {
          headers = {
            "X-Origin-Secret" = {
              operation = "set"
              value     = var.origin_secrets[env]
            }
            "X-Edge-Country" = {
              operation = "remove"
            }
          }
        }
      },
      {
        description = "X-Edge-Country from the edge for ${env}"
        expression  = "(http.host eq \"${var.origin_hosts[env]}\" and ip.src.country ne \"\")"
        action      = "rewrite"
        enabled     = true
        action_parameters = {
          headers = {
            "X-Edge-Country" = {
              operation  = "set"
              expression = "ip.src.country"
            }
          }
        }
      },
    ]
  ])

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
# owner gives (never in the repository). Off while staff_mail_subdomain is empty. Cloudflare mails
# the destination a verification link; nothing is forwarded until it is clicked.
#
# The zone already has Email Routing on, at its apex (outside Terraform). The subdomain therefore
# needs only its own MX and SPF records, as plain DNS records (P-0360). Never the
# `cloudflare_email_routing_dns` resource: its destroy calls Cloudflare's zone-wide "Disable Email
# Routing" (DELETE /zones/{zone}/email/routing/dns, no subdomain sent), which would turn routing
# off for the whole zone and remove the apex MX records. Destroying these records touches only the
# subdomain. envs/edge/tests/staff_mail_routing.tftest.hcl holds that no such resource exists.
locals {
  staff_mail         = var.staff_mail_subdomain != ""
  staff_mail_address = "${var.staff_mail_local_part}@${var.staff_mail_subdomain}"
  # Cloudflare Email Routing's inbound hosts, with the priorities the zone's apex records carry.
  staff_mail_mx = { route1 = 74, route2 = 84, route3 = 39 }
}

resource "cloudflare_dns_record" "staff_mail_mx" {
  for_each = local.staff_mail ? local.staff_mail_mx : {}

  zone_id  = var.zone_id
  name     = var.staff_mail_subdomain
  type     = "MX"
  content  = "${each.key}.mx.cloudflare.net"
  priority = each.value
  proxied  = false
  ttl      = 1
  comment  = "Staff test mailbox (GAP-MOD01-55), Email Routing inbound, managed by Terraform"
}

resource "cloudflare_dns_record" "staff_mail_spf" {
  count = local.staff_mail ? 1 : 0

  zone_id = var.zone_id
  name    = var.staff_mail_subdomain
  type    = "TXT"
  content = "\"v=spf1 include:_spf.mx.cloudflare.net ~all\""
  proxied = false
  ttl     = 1
  comment = "Staff test mailbox (GAP-MOD01-55), Email Routing SPF, managed by Terraform"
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

  depends_on = [cloudflare_dns_record.staff_mail_mx]
}

