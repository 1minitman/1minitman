output "origin_secret_ruleset_id" {
  description = "Id of the late-transform ruleset, or null when no API host is set."
  value       = one(cloudflare_ruleset.origin_secret[*].id)
}
