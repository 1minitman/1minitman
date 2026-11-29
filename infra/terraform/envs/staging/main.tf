# Staging [TR §4.4]: shares no database, Redis, bucket or key with any other environment
# (MOD-00 §4.3 rule 13). No AWS resource (1MM-ADR-0083). Pages projects and their DNS records
# belong to MOD-00-OPS-04; zone-wide settings and rulesets to envs/edge.

locals {
  env = "staging"
}

data "cloudflare_zone" "this" {
  filter = {
    name = var.zone_name
  }
}

module "r2" {
  source = "../../modules/r2_buckets"

  account_id  = var.cloudflare_account_id
  name_prefix = var.bucket_prefix
}

module "neon" {
  source = "../../modules/neon_project"

  name   = "1minitman-${local.env}"
  org_id = var.neon_org_id
}

module "redis" {
  source = "../../modules/upstash_redis"

  name = "1minitman-${local.env}"
}

# The API behind the Cloudflare proxy; the origin accepts only proxied requests [TR §4.3].
resource "cloudflare_dns_record" "api" {
  count = var.api_origin_target == null ? 0 : 1

  zone_id = data.cloudflare_zone.this.zone_id
  name    = var.api_hostname
  type    = "CNAME"
  content = var.api_origin_target
  proxied = true
  ttl     = 1
  comment = "1minitman ${local.env} API (Railway), managed by Terraform"
}
