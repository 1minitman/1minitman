# Staging [TR §4.4]: shares no database, Redis, bucket or key with any other environment
# (MOD-00 §4.3 rule 13). No AWS resource (1MM-ADR-0083). There is no hosted dev environment
# (MOD-00-OPS-02 Recommendation): local development uses docker-compose. Zone-wide settings and
# rulesets belong to envs/edge.

locals {
  env = "staging"

  # The static apps on Cloudflare Pages (MOD-00-OPS-04). CI derives the same project names from
  # the environment name (1minitman-<env>-<app>), so the names are fixed here, not inputs.
  # site-preview (P-1444, TRX-1203, TRX-1219) is the CMS preview project: the site's templates with
  # server output, rendering a draft from its signed token. Staging only; production's preview
  # waits for the owner.
  pages_apps = ["site", "admin", "web", "site-preview"]
  pages_zone_names = toset([
    for app, host in var.pages_hosts : coalesce(host.zone_name, var.zone_name)
  ])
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

# The public origins both services need outside local (P-1162, P-1169): the console and the
# website are the first origin of their Pages project (the custom host when set, else pages.dev),
# and the API is its proxied host at the edge.
locals {
  admin_console_origin = module.pages.origins["admin"][0]
  public_site_url      = module.pages.origins["site"][0]
  public_api_url       = "https://${var.api_hostname}"
  # A28's preview links open <this>/preview/{token} (P-1442, TRX-1217).
  cms_preview_origin = module.pages.origins["site-preview"][0]
  # The browser origins the API answers: every app but the preview project, which reads the API
  # server-side only (TRX-1203), so it never needs CORS.
  browser_origins = flatten([for app, origins in module.pages.origins : origins if app != "site-preview"])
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
      R2_BUCKET_INVOICES   = module.r2.bucket_names["invoices"]
      # Translation publish snapshots (GAP-MOD02-17, P-0346), written with the media token.
      R2_BUCKET_I18N_SNAPSHOTS = module.r2.bucket_names["i18n_snapshots"]
      # Passkeys and bootstrap links (ADMIN_CONSOLE_ORIGIN), template previews and unsubscribe
      # (PUBLIC_SITE_URL), the Twilio SMS webhook check (PUBLIC_API_URL); P-1169.
      ADMIN_CONSOLE_ORIGIN = local.admin_console_origin
      PUBLIC_SITE_URL      = local.public_site_url
      PUBLIC_API_URL       = local.public_api_url
      # The CMS preview project's origin (P-1444); not a secret, the token is the credential.
      CMS_PREVIEW_ORIGIN = local.cms_preview_origin
    },
    # The three browser apps' Pages origins, then any extra origin the owner lists.
    { CORS_ALLOWED_ORIGINS = join(",", distinct(concat(local.browser_origins, var.cors_allowed_origins))) },
    # Messaging (MOD-11-OPS-01): the plain settings only. The vendor keys and signing secrets
    # are sealed variables the owner adds by hand (infra/README.md, "Messaging vendors").
    var.email_from == null ? {} : { EMAIL_FROM = var.email_from },
    var.termii_sender_id == null ? {} : { TERMII_SENDER_ID = var.termii_sender_id },
    var.termii_base_url == null ? {} : { TERMII_BASE_URL = var.termii_base_url },
  )

  worker_variables = merge(
    {
      APP_ENV           = local.env
      LOG_LEVEL         = "info"
      R2_ACCOUNT_ID     = var.cloudflare_account_id
      R2_ENDPOINT       = module.r2.s3_endpoint
      R2_BUCKET_BACKUPS = module.r2.bucket_names["backups"]
      # The media and documents buckets the worker's jobs read and write with the media token
      # (R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY, sealed by hand with the api's values; P-0527):
      # media.process and liveness.template (quarantine, originals, variants), intro.audio.purge
      # (quarantine, originals; GAP-MOD08-46), the console exports (exports) and invoices.render
      # (invoices, P-0526).
      R2_BUCKET_QUARANTINE = module.r2.bucket_names["quarantine"]
      R2_BUCKET_ORIGINALS  = module.r2.bucket_names["originals"]
      R2_BUCKET_VARIANTS   = module.r2.bucket_names["variants"]
      R2_BUCKET_EXPORTS    = module.r2.bucket_names["exports"]
      R2_BUCKET_INVOICES   = module.r2.bucket_names["invoices"]
      # i18n.publish checks the publish snapshots there with the media token (P-0348).
      R2_BUCKET_I18N_SNAPSHOTS = module.r2.bucket_names["i18n_snapshots"]
      # Before production every dump is sealed to a key pair (1MM-ADR-0082); the worker holds the
      # public key only. Without it backups.dump fails on staging and names what is missing.
      BACKUP_ENCRYPTION = "keypair"
    },
    var.backup_public_key == null ? {} : { BACKUP_PUBLIC_KEY = var.backup_public_key },
    # notifications.deliver (MOD-11-WRK-01a, GAP-MOD11-14; MOD-11-WRK-01b, TRX-151): the senders
    # and the link bases, all plain. RESEND_API_KEY, TERMII_API_KEY, FIELD_ENCRYPTION_KEY,
    # REDIS_URL and the TWILIO_* settings (TRX-158) are sealed by hand, with the api's values.
    var.email_from == null ? {} : { EMAIL_FROM = var.email_from },
    var.termii_sender_id == null ? {} : { TERMII_SENDER_ID = var.termii_sender_id },
    var.termii_base_url == null ? {} : { TERMII_BASE_URL = var.termii_base_url },
    {
      ADMIN_CONSOLE_ORIGIN = local.admin_console_origin
      PUBLIC_SITE_URL      = local.public_site_url
      # The base of the List-Unsubscribe link (P-0612); the same value as the api's.
      PUBLIC_API_URL = local.public_api_url
    },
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

# Direct Upload projects for the website, the admin console, the billing web app and the CMS
# preview (P-1444) (MOD-00-OPS-04, GAP-MOD00-44 (a), (b)). Uploads from `develop` are staging's
# live deployments; pull requests upload previews of admin and web under the branch pr-<number>.
module "pages" {
  source = "../../modules/pages_projects"

  account_id        = var.cloudflare_account_id
  production_branch = "develop"

  projects = {
    for app in local.pages_apps : app => {
      name     = "1minitman-${local.env}-${app}"
      hostname = try(var.pages_hosts[app].hostname, null)
      zone_id = (
        contains(keys(var.pages_hosts), app)
        ? data.cloudflare_zone.pages[coalesce(var.pages_hosts[app].zone_name, var.zone_name)].zone_id
        : null
      )
    }
  }
}

# Staging protection [WEB §7], GAP-MOD00-44 (e): nothing of staging's apps is public, the CMS
# preview project included (TRX-1203). Access covers each custom host, each project's pages.dev
# host and every preview under it. The API host
# stays outside Access: the member app, the smoke check and the origin lock need it.
#
# With access_header_check_token on, the website's custom host leaves this application for one
# of its own (module access_site, below), because a service token passes Access on every host
# of the application it is attached to, and the console host forwards /admin/v1 to the API.
locals {
  site_host         = try(var.pages_hosts["site"].hostname, null)
  site_own_access   = var.access_header_check_token && local.site_host != null
  site_access_hosts = local.site_own_access ? [local.site_host] : []
  # The custom hosts of the shared application: known at plan (its pages.dev hosts are not).
  shared_access_hosts = [for app, host in var.pages_hosts : host.hostname if !contains(local.site_access_hosts, host.hostname)]
}

module "access" {
  source = "../../modules/access_app"

  account_id = var.cloudflare_account_id
  name       = "1minitman ${local.env}"
  destinations = concat(
    local.shared_access_hosts,
    flatten([for app, subdomain in module.pages.subdomains : [subdomain, "*.${subdomain}"]]),
  )
  allowed_emails        = var.access_allowed_emails
  allowed_email_domains = var.access_allowed_email_domains
  session_duration      = var.access_session_duration
  # No service token here, ever: this application covers the console host.

  # Order, so the website's host is never without Access: the site's own application exists
  # before the host leaves this one, and when the variable is turned off the host is back here
  # before the site's application is destroyed. For a moment both cover the host: this one as
  # the bare host, the site's as `<host>/*` (Cloudflare refused the same bare host in two
  # applications, 409 code 12132, on 11 Dec 2026). If Cloudflare refuses this overlap too, the
  # apply stops before this application changes, with the host still protected here; do not work
  # around it (infra/README.md).
  depends_on = [module.access_site]
}

# The website's custom host alone, with the same e-mail allow list plus the Service Auth policy
# of the deploy's header check (MOD-00-OPS-03 follow-up). Off by default. Its destination is the
# host with every path, `<host>/*`: it covers what the bare host covers (the host and every path
# under it, per Cloudflare's application paths), and is not the same destination as the bare host
# the shared application lists until the switch completes (MOD-00-OPS-followup-site-access-overlap).
module "access_site" {
  source = "../../modules/access_app"
  count  = var.access_header_check_token ? 1 : 0

  account_id            = var.cloudflare_account_id
  name                  = "1minitman ${local.env} site"
  destinations          = [for host in local.site_access_hosts : "${host}/*"]
  allowed_emails        = var.access_allowed_emails
  allowed_email_domains = var.access_allowed_email_domains
  session_duration      = var.access_session_duration
  service_token_name    = "header-check"
}

# The reach of the header check's token is held by preconditions on the output
# access_header_check_expires_at (outputs.tf): a broken reach is an error at plan, not a warning.

# Admin edge (TRX-009, GAP-MOD01-01, MOD-01-API-01): the console calls its own origin, and this
# Worker forwards `<admin host>/admin/v1*` to the API, so the SameSite=Strict, host-only session
# cookie is sent and the API host itself never exposes /admin/v1. The Worker keeps the caller's
# address only on a same-zone subrequest, hence the precondition. Free plan: Workers' free tier.
locals {
  admin_host = try(var.pages_hosts["admin"].hostname, null)
  admin_zone = try(coalesce(var.pages_hosts["admin"].zone_name, var.zone_name), null)
  admin_edge = local.admin_host != null && var.admin_edge_secret != null && trimspace(var.api_hostname) != ""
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
  site_zone        = try(coalesce(var.pages_hosts["site"].zone_name, var.zone_name), null)
  site_maintenance = var.site_maintenance_edge && local.site_host != null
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

# Location echo (MOD-00-OPS-followup-location-headers, P-0340; GAP-MOD01-32, GAP-MOD01-58): for
# the spoof test of the visitor-location headers. Staging only (this root), on the website host
# behind its own Access application, so only the header-check service token or an allowed
# sign-in reaches it. Answers only the location headers and request.cf fields. Off by default
# (location_echo_edge); turned off again right after the test.
locals {
  location_echo = var.location_echo_edge && local.site_own_access
}

resource "cloudflare_workers_script" "location_echo" {
  count = local.location_echo ? 1 : 0

  account_id         = var.cloudflare_account_id
  script_name        = "1minitman-${local.env}-location-echo"
  content            = file("${path.module}/../../../workers/location-echo/worker.js")
  main_module        = "worker.js"
  compatibility_date = "2026-12-01"
}

resource "cloudflare_workers_route" "location_echo" {
  count = local.location_echo ? 1 : 0

  zone_id = data.cloudflare_zone.pages[local.site_zone].zone_id
  pattern = "${local.site_host}/__edge-location"
  script  = cloudflare_workers_script.location_echo[0].script_name

  lifecycle {
    precondition {
      condition     = local.env == "staging" && contains(local.site_access_hosts, local.site_host)
      error_message = "The location echo runs on staging only, on the website host its own Access application covers."
    }
    precondition {
      condition     = local.site_zone == var.zone_name
      error_message = "The website host must be in zone_name: the managed transform under test is set on that zone (envs/edge)."
    }
  }
}
