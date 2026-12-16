output "origin_secret_ruleset_id" {
  description = "Id of the late-transform ruleset, or null when no API host is set."
  value       = one(cloudflare_ruleset.origin_secret[*].id)
}

output "origin_rules" {
  description = "The late-transform rules as expression and header operations, values left out (tests)."
  value = flatten([
    for ruleset in cloudflare_ruleset.origin_secret : [
      for rule in ruleset.rules : {
        expression = rule.expression
        headers = {
          for name, header in rule.action_parameters.headers :
          name => "${header.operation}${header.expression == null ? "" : " ${header.expression}"}"
        }
      }
    ]
  ])
}

output "visitor_location_headers_id" {
  description = "Id of the managed transforms resource, one element when visitor_location_headers is on (tests)."
  value       = cloudflare_managed_transforms.this[*].zone_id
}

output "visitor_location_headers_ids" {
  description = "The managed request transforms this module turns on (tests)."
  value       = flatten([for t in cloudflare_managed_transforms.this : [for h in t.managed_request_headers : h.id if h.enabled]])
}

output "staff_mail_address" {
  description = "The staff address that forwards (GAP-MOD01-55), or null when staff mail routing is off."
  value       = local.staff_mail ? local.staff_mail_address : null
}


output "staff_mail_resources" {
  description = "The subdomain the staff MX records are on and the addresses its rules match (tests)."
  value = concat(
    distinct([for record in cloudflare_dns_record.staff_mail_mx : record.name]),
    flatten([for rule in cloudflare_email_routing_rule.staff : [for m in rule.matchers : m.value]]),
  )
}


output "staff_mail_records" {
  description = "The staff subdomain's DNS records as type and content (tests)."
  value = concat(
    [for record in cloudflare_dns_record.staff_mail_mx : "MX ${record.priority} ${record.content}"],
    [for record in cloudflare_dns_record.staff_mail_spf : "TXT ${record.content}"],
  )
}
