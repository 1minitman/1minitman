output "origin_secret_ruleset_id" {
  description = "Id of the late-transform ruleset, or null when no API host is set."
  value       = one(cloudflare_ruleset.origin_secret[*].id)
}

output "staff_mail_address" {
  description = "The staff address that forwards (GAP-MOD01-55), or null when staff mail routing is off."
  value       = local.staff_mail ? local.staff_mail_address : null
}


output "staff_mail_resources" {
  description = "The subdomain routing is enabled on and the addresses its rules match (tests)."
  value = concat(
    cloudflare_email_routing_dns.staff[*].name,
    flatten([for rule in cloudflare_email_routing_rule.staff : [for m in rule.matchers : m.value]]),
  )
}
