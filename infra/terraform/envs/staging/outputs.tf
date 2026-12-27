output "r2_buckets" {
  description = "Bucket name per role, for the R2_BUCKET_* host variables."
  value       = module.r2.bucket_names
}

output "neon_project_id" {
  description = "Neon project id."
  value       = module.neon.project_id
}

output "neon_host" {
  description = "Direct database host, for DATABASE_MIGRATION_URL and the role URLs."
  value       = module.neon.host
}

output "neon_pooler_host" {
  description = "Pooled database host."
  value       = module.neon.pooler_host
}

output "redis_endpoint" {
  description = "Redis host, for REDIS_URL."
  value       = module.redis.endpoint
}

output "redis_port" {
  description = "Redis port."
  value       = module.redis.port
}

output "r2_endpoint" {
  description = "S3 endpoint of the staging buckets (R2_ENDPOINT, set on Railway by Terraform)."
  value       = module.r2.s3_endpoint
}

output "railway_project_id" {
  description = "Railway project id; CI deploys to it (MOD-00-OPS-03)."
  value       = module.railway.project_id
}

output "railway_environment_id" {
  description = "Railway environment id."
  value       = module.railway.environment_id
}

output "railway_service_ids" {
  description = "Railway service ids of api and worker."
  value = {
    api    = module.railway.api_service_id
    worker = module.railway.worker_service_id
  }
}

output "api_origin_url" {
  description = "Direct address of the api origin, for the smoke check (STAGING_ORIGIN_URL). Every request there must get 404."
  value       = "https://${module.railway.api_origin_domain}"
}

output "pages_projects" {
  description = "Pages project name per app; CI deploys to 1minitman-<env>-<app>, the same names."
  value       = module.pages.names
}

output "pages_origins" {
  description = "Browser origins per app (custom host and pages.dev host); PUBLIC_SITE_URL is the site's first entry."
  value       = module.pages.origins
}

output "access_application_aud" {
  description = "Audience tag of the staging Access application."
  value       = module.access.aud
}

# The header check's service token (MOD-00-OPS-03 follow-up). Sensitive: `terraform output` shows
# "<sensitive>"; read one value with `terraform output -raw <name>` and put it straight into the
# GitHub `staging` environment's secret of the same purpose. Null while the token is off.
output "access_header_check_client_id" {
  description = "GitHub staging secret CF_ACCESS_CLIENT_ID."
  value       = one(module.access_site[*].service_token_client_id)
  sensitive   = true
}

output "access_header_check_client_secret" {
  description = "GitHub staging secret CF_ACCESS_CLIENT_SECRET."
  value       = one(module.access_site[*].service_token_client_secret)
  sensitive   = true
}

output "access_header_check_expires_at" {
  description = "When the header check's service token expires and must be replaced."
  value       = one(module.access_site[*].service_token_expires_at)

  # The reach of the token, held at every plan. A failed precondition is an error: the plan
  # stops. (A check block would only warn.) Every value here is known at plan. Lists are
  # compared as lists: `==` between a list and a bracketed tuple is always false.
  precondition {
    condition     = !module.access.has_service_token
    error_message = "The staging Access application that covers the console must not let a service token through."
  }
  precondition {
    condition = alltrue([
      for site in module.access_site :
      site.has_service_token && local.site_host != null && length(setsymmetricdifference(
        site.destinations,
        concat(["${local.site_host}/*"], [for host in local.web_access_hosts : "${host}/*"]),
      )) == 0
    ])
    error_message = "The header-check token may reach the website's and the billing web app's custom hosts only: its application must list those hosts, every path (<host>/*), and nothing else."
  }
  precondition {
    condition     = !contains(local.header_check_hosts, coalesce(try(var.pages_hosts["admin"].hostname, null), "-"))
    error_message = "The header-check token must never reach the console's host: it forwards /admin/v1 to the API."
  }
  precondition {
    condition = !var.access_header_check_token || alltrue([
      for host in local.header_check_hosts : !contains(local.shared_access_hosts, host)
    ])
    error_message = "With the header-check token on, the website's and the web app's custom hosts must not also be in the shared staging Access application."
  }
}
