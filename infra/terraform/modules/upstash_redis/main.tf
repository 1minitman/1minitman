# One Redis database per environment [TR §4.4]. New Upstash databases are "global" with a primary
# region; no read regions, so the data stays in eu-central-1. TLS is always on.
resource "upstash_redis_database" "this" {
  database_name  = var.name
  region         = "global"
  primary_region = var.primary_region
  tls            = true
  eviction       = false

  # Holds data: a plan that would destroy it fails instead. Remove this deliberately to retire it.
  lifecycle {
    prevent_destroy = true
  }
}
