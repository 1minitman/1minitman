output "application_id" {
  description = "Id of the Access application; null when create_application is false."
  value       = one(cloudflare_zero_trust_access_application.this[*].id)
}

output "aud" {
  description = "Application audience tag (AUD), for any origin that later verifies the Access JWT."
  value       = one(cloudflare_zero_trust_access_application.this[*].aud)
}

output "service_token_client_id" {
  description = "Client id of the service token (the CF-Access-Client-Id header); null when no token is asked for."
  value       = one(cloudflare_zero_trust_access_service_token.reader[*].client_id)
  sensitive   = true
}

output "service_token_client_secret" {
  description = "Client secret of the service token (the CF-Access-Client-Secret header); null when no token is asked for. Kept in the state; never print it in a log."
  value       = one(cloudflare_zero_trust_access_service_token.reader[*].client_secret)
  sensitive   = true
}

output "service_token_expires_at" {
  description = "When the service token stops working; null when no token is asked for."
  value       = one(cloudflare_zero_trust_access_service_token.reader[*].expires_at)
}

output "has_service_token" {
  description = "Whether this application lets a service token through. Known at plan time, for checks in the root."
  value       = var.service_token_name != null
}

output "destinations" {
  description = "The hosts this application protects, as given."
  value       = var.destinations
}

output "has_application" {
  description = "Whether the application itself exists. Known at plan time, for checks in the root."
  value       = var.create_application
}
