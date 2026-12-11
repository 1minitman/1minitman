output "origin_secret_ruleset_id" {
  description = "Id of the late-transform ruleset, or null when no API host is set."
  value       = one(cloudflare_ruleset.origin_secret[*].id)
}

output "visitor_location_headers_id" {
  description = "Id of the managed transforms resource, one element when visitor_location_headers is on (tests)."
  value       = cloudflare_managed_transforms.this[*].zone_id
}

output "visitor_location_headers_ids" {
  description = "The managed request transforms this module turns on (tests)."
  value       = flatten([for t in cloudflare_managed_transforms.this : [for h in t.managed_request_headers : h.id if h.enabled]])
}
