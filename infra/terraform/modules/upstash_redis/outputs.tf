output "endpoint" {
  description = "Redis host; OPS-02 builds REDIS_URL (rediss://) from it and the password."
  value       = upstash_redis_database.this.endpoint
}

output "port" {
  description = "Redis port."
  value       = upstash_redis_database.this.port
}
