output "project_id" {
  description = "Neon project id."
  value       = neon_project.this.id
}

output "host" {
  description = "Direct (unpooled) host of the default branch; OPS-02 builds the role URLs from it."
  value       = neon_project.this.database_host
}

output "pooler_host" {
  description = "Pooled host of the default branch."
  value       = neon_project.this.database_host_pooler
}
