# Staging [TR §4.4]: shares no database, Redis, bucket or key with any other environment
# (MOD-00 §4.3 rule 13). No AWS resource (1MM-ADR-0083). There is no hosted dev environment
# (MOD-00-OPS-02 Recommendation): local development uses docker-compose. Pages projects and their DNS records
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

# The api and worker services on Railway, EU West (MOD-00-OPS-02). Only plain values are set
# here; the owner adds the secrets by hand as sealed variables (infra/README.md, "Railway").
module "railway" {
  source = "../../modules/railway_app"

  project_name           = "1minitman-${local.env}"
  environment_name       = local.env
  workspace_id           = var.railway_workspace_id
  region                 = var.railway_region
  api_hostname           = var.api_hostname
  origin_check_subdomain = var.origin_check_subdomain

  api_variables = merge(
    {
      APP_ENV              = local.env
      LOG_LEVEL            = "info"
      API_PORT             = "4000"
      R2_ACCOUNT_ID        = var.cloudflare_account_id
      R2_ENDPOINT          = module.r2.s3_endpoint
      R2_BUCKET_QUARANTINE = module.r2.bucket_names["quarantine"]
      R2_BUCKET_ORIGINALS  = module.r2.bucket_names["originals"]
      R2_BUCKET_VARIANTS   = module.r2.bucket_names["variants"]
      R2_BUCKET_EXPORTS    = module.r2.bucket_names["exports"]
      R2_BUCKET_BACKUPS    = module.r2.bucket_names["backups"]
    },
    length(var.cors_allowed_origins) > 0 ? { CORS_ALLOWED_ORIGINS = join(",", var.cors_allowed_origins) } : {},
  )

  worker_variables = merge(
    {
      APP_ENV           = local.env
      LOG_LEVEL         = "info"
      R2_ACCOUNT_ID     = var.cloudflare_account_id
      R2_ENDPOINT       = module.r2.s3_endpoint
      R2_BUCKET_BACKUPS = module.r2.bucket_names["backups"]
      # Before production every dump is sealed to a key pair (1MM-ADR-0082); the worker holds the
      # public key only. Without it backups.dump fails on staging and names what is missing.
      BACKUP_ENCRYPTION = "keypair"
    },
    var.backup_public_key == null ? {} : { BACKUP_PUBLIC_KEY = var.backup_public_key },
  )
}

# The API behind the Cloudflare proxy; the origin accepts only proxied requests [TR §4.3]. The
# target is the CNAME Railway gives the api service's custom domain.
resource "cloudflare_dns_record" "api" {
  zone_id = data.cloudflare_zone.this.zone_id
  name    = var.api_hostname
  type    = "CNAME"
  content = module.railway.api_dns_target
  proxied = true
  ttl     = 1
  comment = "1minitman ${local.env} API (Railway), managed by Terraform"
}

# The TXT record Railway asks for before it serves the custom domain. Turn it off with
# railway_domain_verification = false if Railway gives no verification record.
resource "cloudflare_dns_record" "api_verification" {
  count = var.railway_domain_verification ? 1 : 0

  zone_id = data.cloudflare_zone.this.zone_id
  name = (
    endswith(module.railway.api_dns_verification.host_label, var.zone_name)
    ? module.railway.api_dns_verification.host_label
    : "${module.railway.api_dns_verification.host_label}.${var.zone_name}"
  )
  type    = "TXT"
  content = module.railway.api_dns_verification.value
  proxied = false
  ttl     = 1
  comment = "Railway custom domain verification, ${local.env} API, managed by Terraform"
}
