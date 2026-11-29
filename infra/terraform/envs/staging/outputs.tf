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
