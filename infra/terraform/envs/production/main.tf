# Production [TR §4.4]: shares no database, Redis, bucket or key with any other environment
# (MOD-00 §4.3 rule 13). It mirrors envs/staging and reuses the same modules (MOD-19-OPS-01,
# P-1136). Differences from staging: APP_ENV production, backups wrapped by KMS (no key pair),
# the Pages projects take uploads from the `production` branch, the three Pages hosts are
# required, and nothing here is behind Cloudflare's sign-in gate: the apps are public. Staging's
# test-only pieces (its sign-in gate and the visitor-location test Worker) have no place here.
#
# Agents never plan or apply this root; the owner does, by hand (infra/README.md, "Production").
# There is no AWS provider: the KMS key is created by the owner (1MM-ADR-0083), and only its ARN
# and region reach the services, as plain variables. Zone-wide settings and rulesets belong to
# envs/edge.

locals {
  env = "production"

  # The static apps on Cloudflare Pages (MOD-00-OPS-04). CI derives the same project names from
  # the environment name (1minitman-<env>-<app>), so the names are fixed here, not inputs.
  pages_apps = ["site", "admin", "web"]
  pages_zone_names = toset([
    for app, host in var.pages_hosts : coalesce(host.zone_name, var.zone_name)
  ])
  # deploy.yml uploads production's apps from the `production` branch, which makes each upload
  # the project's live deployment.
  pages_branch = "production"

  site_host = var.pages_hosts["site"].hostname
}

data "cloudflare_zone" "this" {
  filter = {
    name = var.zone_name
  }
}

# A Pages host may sit in another zone than the API (the console is on its own domain,
# 1MM-ADR-0028), so each host names its zone; the default is zone_name.
data "cloudflare_zone" "pages" {
  for_each = local.pages_zone_names

  filter = {
    name = each.key
  }
}

# The buckets of modules/r2_buckets, with this environment's prefix.
# TODO(owner): GAP-MOD04-57 asks for an evidence bucket and its own token. No code reads a bucket
# name for it yet (only the R2_EVIDENCE_* keys are read), so no bucket and no variable is added
# here until the code defines the name (owner decision D7).
module "r2" {
  source = "../../modules/r2_buckets"

  account_id  = var.cloudflare_account_id
  name_prefix = var.bucket_prefix
  # P-1480: empty until launch; then the production console's origin (owner decision).
  quarantine_upload_enabled = length(var.quarantine_upload_origins) > 0
  quarantine_upload_origins = var.quarantine_upload_origins
}

module "neon" {
  source = "../../modules/neon_project"

  name                      = "1minitman-${local.env}"
  org_id                    = var.neon_org_id
  history_retention_seconds = var.neon_history_retention_seconds
}

module "redis" {
  source = "../../modules/upstash_redis"

  name = "1minitman-${local.env}"
}

# The plain variables of the api and worker services. Only plain values are set here; the owner
# adds the secrets by hand as sealed variables (infra/README.md, "Variables, production"). Never
# here: FIELD_ENCRYPTION_KEY and BACKUP_PUBLIC_KEY (production refuses the local key and the key
# pair: KMS wraps both), SIM_SWAP_SIGNAL (production accepts only `off`, its default).
locals {
  # Values both services read under the same name.
  shared_variables = {
    APP_ENV                  = local.env
    LOG_LEVEL                = "info"
    R2_ACCOUNT_ID            = var.cloudflare_account_id
    R2_ENDPOINT              = module.r2.s3_endpoint
    R2_BUCKET_QUARANTINE     = module.r2.bucket_names["quarantine"]
    R2_BUCKET_ORIGINALS      = module.r2.bucket_names["originals"]
    R2_BUCKET_VARIANTS       = module.r2.bucket_names["variants"]
    R2_BUCKET_EXPORTS        = module.r2.bucket_names["exports"]
    R2_BUCKET_BACKUPS        = module.r2.bucket_names["backups"]
    R2_BUCKET_INVOICES       = module.r2.bucket_names["invoices"]
    R2_BUCKET_I18N_SNAPSHOTS = module.r2.bucket_names["i18n_snapshots"]
    # Link bases: staff links, member links, and the List-Unsubscribe and SMS webhook base.
    ADMIN_CONSOLE_ORIGIN = "https://${var.pages_hosts["admin"].hostname}"
    PUBLIC_SITE_URL      = "https://${var.pages_hosts["site"].hostname}"
    PUBLIC_API_URL       = "https://${var.api_hostname}"
    # The KMS key that wraps field data keys and each backup's data key (TRX-011, 1MM-ADR-0083).
    # The ARN and region are not secrets; the AWS credentials are sealed by hand.
    AWS_REGION     = var.aws_region
    AWS_KMS_KEY_ID = var.kms_key_arn
  }

  api_variables = merge(
    local.shared_variables,
    { API_PORT = "4000" },
    # The three Pages origins, then any extra origin the owner lists.
    { CORS_ALLOWED_ORIGINS = join(",", distinct(concat(flatten(values(module.pages.origins)), var.cors_allowed_origins))) },
    # Messaging (MOD-11-OPS-01): the plain settings only. The vendor keys and signing secrets
    # are sealed variables the owner adds by hand (infra/README.md, "Messaging vendors").
    var.email_from == null ? {} : { EMAIL_FROM = var.email_from },
    var.termii_sender_id == null ? {} : { TERMII_SENDER_ID = var.termii_sender_id },
    var.termii_base_url == null ? {} : { TERMII_BASE_URL = var.termii_base_url },
  )

  worker_variables = merge(
    local.shared_variables,
    # Production accepts only `kms` (apps/worker/src/config/env.ts): each dump's data key is
    # wrapped by AWS_KMS_KEY_ID. No BACKUP_PUBLIC_KEY.
    { BACKUP_ENCRYPTION = "kms" },
    # notifications.deliver (MOD-11-WRK-01a, MOD-11-WRK-01b): the senders, all plain.
    var.email_from == null ? {} : { EMAIL_FROM = var.email_from },
    var.termii_sender_id == null ? {} : { TERMII_SENDER_ID = var.termii_sender_id },
    var.termii_base_url == null ? {} : { TERMII_BASE_URL = var.termii_base_url },
  )
}

# The api and worker services on Railway, EU West (MOD-00-OPS-02).
module "railway" {
  source = "../../modules/railway_app"

  project_name           = "1minitman-${local.env}"
  environment_name       = local.env
  workspace_id           = var.railway_workspace_id
  region                 = var.railway_region
  num_replicas           = var.railway_replicas
  worker_num_replicas    = var.railway_worker_replicas
  api_hostname           = var.api_hostname
  origin_check_subdomain = var.origin_check_subdomain

  api_variables    = local.api_variables
  worker_variables = local.worker_variables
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

# The sending domain's records for Resend: SPF and the bounce MX on the return-path name, the
# DKIM key, and DMARC (MOD-11-OPS-01). Never proxied: mail records must answer as they are.
resource "cloudflare_dns_record" "mail" {
  for_each = var.mail_dns_records

  zone_id  = data.cloudflare_zone.this.zone_id
  name     = each.value.name
  type     = each.value.type
  content  = each.value.content
  priority = each.value.priority
  proxied  = false
  ttl      = 1
  comment  = "1minitman ${local.env} mail (${each.key}), managed by Terraform"
}

# Direct Upload projects for the website, the admin console and the billing web app
# (MOD-00-OPS-04). Uploads from `production` are the live deployments. Every app has its custom
# host (pages_hosts requires all three).
module "pages" {
  source = "../../modules/pages_projects"

  account_id        = var.cloudflare_account_id
  production_branch = local.pages_branch

  projects = {
    for app in local.pages_apps : app => {
      name     = "1minitman-${local.env}-${app}"
      hostname = var.pages_hosts[app].hostname
      zone_id  = data.cloudflare_zone.pages[coalesce(var.pages_hosts[app].zone_name, var.zone_name)].zone_id
    }
  }
}

# Admin edge (TRX-009, GAP-MOD01-01, MOD-01-API-01): the console calls its own origin, and this
# Worker forwards `<admin host>/admin/v1*` to the API, so the SameSite=Strict, host-only session
# cookie is sent and the API host itself never exposes /admin/v1. The Worker keeps the caller's
# address only on a same-zone subrequest, hence the precondition: production needs an API host
# inside the console's zone (owner decision D2).
locals {
  admin_host = var.pages_hosts["admin"].hostname
  admin_zone = coalesce(var.pages_hosts["admin"].zone_name, var.zone_name)
  admin_edge = var.admin_edge_secret != null && trimspace(var.api_hostname) != ""
}

resource "cloudflare_workers_script" "admin_edge" {
  count = local.admin_edge ? 1 : 0

  account_id         = var.cloudflare_account_id
  script_name        = "1minitman-${local.env}-admin-edge"
  content            = file("${path.module}/../../../workers/admin-edge/worker.js")
  main_module        = "worker.js"
  compatibility_date = "2026-12-01"

  bindings = [
    { type = "plain_text", name = "API_ORIGIN", text = "https://${var.api_hostname}" },
    { type = "secret_text", name = "ADMIN_EDGE_SECRET", text = var.admin_edge_secret },
    # The zone's Transform Rule (modules/cloudflare_edge) does not add X-Origin-Secret to this
    # Worker's same-zone subrequest, so the Worker sends it (MOD-01-OPS-followup-admin-edge-origin-secret).
    { type = "secret_text", name = "ORIGIN_SHARED_SECRET", text = var.origin_shared_secret },
  ]

  lifecycle {
    precondition {
      condition     = var.origin_shared_secret != null
      error_message = "The admin edge needs origin_shared_secret (TF_VAR_origin_shared_secret, the value Railway's ORIGIN_SHARED_SECRET holds): without it the API's origin lock refuses every admin request."
    }
  }
}

resource "cloudflare_workers_route" "admin_edge" {
  count = local.admin_edge ? 1 : 0

  zone_id = data.cloudflare_zone.pages[local.admin_zone].zone_id
  pattern = "${local.admin_host}/admin/v1*"
  script  = cloudflare_workers_script.admin_edge[0].script_name

  lifecycle {
    precondition {
      condition     = local.admin_zone == var.zone_name
      error_message = "The admin host must be in the API's zone (zone_name) for the admin edge to pass the caller's address; put the API on a proxied host in the admin zone first."
    }
  }
}

# Website maintenance edge (MOD-02-WEB-02b, GAP-MOD00-56 (c), [WEB W39]): a real 503 with
# Retry-After on the site's form pages while maintenance is on; every other path never reaches
# the Worker. Only adds: a script and one route per listed path, none while the list is empty.
# Off by default (site_maintenance_edge). Workers' free tier; token needs Workers Scripts Edit
# and Workers Routes Edit (infra/README.md).
locals {
  site_zone        = coalesce(var.pages_hosts["site"].zone_name, var.zone_name)
  site_maintenance = var.site_maintenance_edge
}

resource "cloudflare_workers_script" "site_maintenance" {
  count = local.site_maintenance ? 1 : 0

  account_id         = var.cloudflare_account_id
  script_name        = "1minitman-${local.env}-site-maintenance"
  content            = file("${path.module}/../../../workers/site-maintenance/worker.js")
  main_module        = "worker.js"
  compatibility_date = "2026-12-01"

  bindings = [
    { type = "plain_text", name = "CONFIG_URL", text = "https://${var.api_hostname}/public/v1/config" },
    {
      type = "plain_text"
      name = "FORMS"
      text = jsonencode({ for path, form in var.site_maintenance_paths : "${local.site_host}${path}" => form })
    },
    # The config read is a same-zone subrequest the zone's Transform Rule does not reach, so the
    # Worker sends X-Origin-Secret itself, as the admin edge does (P-0280).
    { type = "secret_text", name = "ORIGIN_SHARED_SECRET", text = var.origin_shared_secret },
  ]

  lifecycle {
    precondition {
      condition     = var.origin_shared_secret != null
      error_message = "The website maintenance edge needs origin_shared_secret (TF_VAR_origin_shared_secret, the value Railway's ORIGIN_SHARED_SECRET holds): without it the API's origin lock refuses the config read and the Worker never pauses a page."
    }
  }
}

resource "cloudflare_workers_route" "site_maintenance" {
  for_each = local.site_maintenance ? var.site_maintenance_paths : {}

  zone_id = data.cloudflare_zone.pages[local.site_zone].zone_id
  pattern = "${local.site_host}${each.key}"
  script  = cloudflare_workers_script.site_maintenance[0].script_name
}
