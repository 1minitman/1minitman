output "application_id" {
  description = "Id of the Access application."
  value       = cloudflare_zero_trust_access_application.this.id
}

output "aud" {
  description = "Application audience tag (AUD), for any origin that later verifies the Access JWT."
  value       = cloudflare_zero_trust_access_application.this.aud
}
