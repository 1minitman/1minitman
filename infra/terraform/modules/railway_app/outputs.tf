output "project_id" {
  description = "Railway project id (CI deploys to it in MOD-00-OPS-03)."
  value       = railway_project.this.id
}

output "environment_id" {
  description = "Railway environment id."
  value       = local.environment_id
}

output "api_service_id" {
  description = "Railway id of the api service."
  value       = railway_service.api.id
}

output "worker_service_id" {
  description = "Railway id of the worker service."
  value       = railway_service.worker.id
}

output "api_dns_target" {
  description = "CNAME target of the api custom domain; the proxied Cloudflare record points here."
  value       = railway_custom_domain.api.dns_record_value
}

output "api_dns_verification" {
  description = "TXT record Railway asks for to verify the custom domain: host label and value (either may be empty)."
  value = {
    host_label = railway_custom_domain.api.verification_host_label
    value      = railway_custom_domain.api.verification_record_value
  }
}

output "api_origin_domain" {
  description = "The api service's own Railway domain, for the smoke check (STAGING_ORIGIN_URL)."
  value       = railway_service_domain.api_origin.domain
}
