variable "cloudflare_account_id" {
  description = "Cloudflare account id (GitHub secret CLOUDFLARE_ACCOUNT_ID). Set through TF_VAR_cloudflare_account_id."
  type        = string
}

variable "zone_name" {
  description = "Domain of the Cloudflare zone that holds the staging host names. Owner input."
  type        = string
}

variable "api_hostname" {
  description = "Staging API host name, a full name inside zone_name; https://<api_hostname> is PUBLIC_API_URL of the api and worker services. Owner input (GAP-MOD00-13)."
  type        = string
}

variable "bucket_prefix" {
  description = "Prefix of the staging R2 bucket names. Recommendation (GAP-MOD00-41 (a))."
  type        = string
  default     = "staging-"
}

variable "neon_org_id" {
  description = "Neon organisation id when the API key belongs to an organisation; null for a personal account. Owner input."
  type        = string
  default     = null
}

variable "railway_workspace_id" {
  description = "Railway workspace id; needed only when RAILWAY_TOKEN reaches several workspaces. Owner input."
  type        = string
  default     = null
}

variable "railway_region" {
  description = "Railway region of the api and worker services: EU West (Amsterdam) [OD-11]. Recommendation (GAP-MOD00-42 (b))."
  type        = string
  default     = "europe-west4-drams3a"
}

variable "origin_check_subdomain" {
  description = "Subdomain of the api service's own Railway domain (<subdomain>.up.railway.app), used only by the smoke check. Railway subdomains are global, so the owner may need another. Recommendation (GAP-MOD00-42 (c))."
  type        = string
  default     = "minitman-staging-origin"
}

variable "railway_domain_verification" {
  description = "Create the TXT record Railway asks for to verify the api custom domain."
  type        = bool
  default     = true
}

variable "cors_allowed_origins" {
  description = "Extra browser origins allowed to call the staging API. The Pages origins of site, admin and web (custom host and pages.dev host) are added by Terraform (MOD-00-OPS-04)."
  type        = list(string)
  default     = []
}

variable "backup_public_key" {
  description = "Staging X25519 public key for backups.dump (pnpm --filter @1minitman/worker backup:keygen); public, so it may live in terraform.tfvars. The private key stays in the password manager (1MM-ADR-0082)."
  type        = string
  default     = null
}

variable "pages_hosts" {
  description = "Custom host per Pages app (site, admin, web, site-preview), each a full name in zone_name or in the zone named by zone_name inside the entry. Owner input (GAP-MOD00-13, GAP-MOD00-44 (c)); an app left out answers on its pages.dev host only."
  type = map(object({
    hostname  = string
    zone_name = optional(string)
  }))
  default = {}

  validation {
    condition     = alltrue([for app in keys(var.pages_hosts) : contains(["site", "admin", "web", "site-preview"], app)])
    error_message = "pages_hosts keys are site, admin, web and site-preview."
  }
}

variable "access_allowed_emails" {
  description = "E-mail addresses let through Cloudflare Access on staging. Personal data: terraform.tfvars only, never committed. Owner input (GAP-MOD00-44 (e))."
  type        = list(string)
  default     = []
  # Never shown in plan output or a failed check's message: the Actions logs are public (P-0344).
  sensitive = true
}

variable "access_allowed_email_domains" {
  description = "E-mail domains let through Cloudflare Access on staging. Owner input (GAP-MOD00-44 (e))."
  type        = list(string)
  default     = []
  # Never shown in plan output or a failed check's message: the Actions logs are public (P-0344).
  sensitive = true
}

variable "access_session_duration" {
  description = "How long a staging Access sign-in lasts. Recommendation (GAP-MOD00-44 (e))."
  type        = string
  default     = "24h"
}

variable "access_header_check_token" {
  description = "Give the website's custom host (pages_hosts.site) its own Access application with the service token \"header-check\" and its Service Auth policy, so the deploy's header check can read the staging site. The token reaches that host only. Off by default: nothing changes until the owner turns it on."
  type        = bool
  default     = false

  validation {
    condition     = !var.access_header_check_token || try(var.pages_hosts["site"].hostname, null) != null
    error_message = "access_header_check_token needs the website's custom host: set pages_hosts.site."
  }
}

variable "mail_dns_records" {
  description = "DNS records of the sending domain, copied from the Resend dashboard (Domains, the domain, DNS records), plus the DMARC record (MOD-11-OPS-01). All public values. Names are full names inside zone_name; the map key is any label. Owner input."
  type = map(object({
    name     = string
    type     = string
    content  = string
    priority = optional(number)
  }))
  default = {}

  validation {
    condition     = alltrue([for record in values(var.mail_dns_records) : contains(["TXT", "MX", "CNAME"], record.type)])
    error_message = "mail_dns_records types are TXT, MX and CNAME."
  }

  validation {
    condition     = alltrue([for record in values(var.mail_dns_records) : (record.type == "MX") == (record.priority != null)])
    error_message = "An MX record needs a priority; no other type takes one."
  }
}

variable "email_from" {
  description = "EMAIL_FROM of the api service: \"Name <address@domain>\" on the domain verified at Resend (MOD-11-OPS-01). Not a secret. Owner input."
  type        = string
  default     = null
}

variable "termii_sender_id" {
  description = "TERMII_SENDER_ID of the api service: the sender name approved at Termii (MOD-11-OPS-01). Not a secret. Owner input."
  type        = string
  default     = null
}

variable "termii_base_url" {
  description = "TERMII_BASE_URL of the api service: the account's own API base URL from the Termii dashboard (MOD-11-OPS-01). Not a secret. Owner input."
  type        = string
  default     = null

  validation {
    condition     = var.termii_base_url == null || can(regex("^https://[^/]+$", var.termii_base_url))
    error_message = "termii_base_url is https://<host> with no path and no trailing slash."
  }
}

variable "admin_edge_secret" {
  description = "Shared secret of the admin edge Worker (TRX-009, MOD-01-API-01): sent as X-Admin-Edge and checked by the API, where the owner sets the same value as the sealed variable ADMIN_EDGE_SECRET. At least 32 characters (openssl rand -hex 32). Null: no admin edge, so the console cannot reach /admin/v1. Owner input."
  type        = string
  default     = null
  sensitive   = true

  validation {
    condition     = var.admin_edge_secret == null || length(coalesce(var.admin_edge_secret, "")) >= 32
    error_message = "admin_edge_secret needs at least 32 characters."
  }
}

variable "origin_shared_secret" {
  description = "ORIGIN_SHARED_SECRET for the admin edge Worker, which sends it as X-Origin-Secret: the zone's Transform Rule does not reach the Worker's same-zone subrequest. The same value as Railway's ORIGIN_SHARED_SECRET and TF_VAR_origin_secrets in envs/edge. At least 32 characters. Needed whenever the admin edge is on. Owner input."
  type        = string
  default     = null
  sensitive   = true

  validation {
    condition     = var.origin_shared_secret == null || length(coalesce(var.origin_shared_secret, "")) >= 32
    error_message = "origin_shared_secret needs at least 32 characters."
  }
}

variable "site_maintenance_edge" {
  description = "Deploy the website's maintenance Worker (MOD-02-WEB-02b, GAP-MOD00-56 (c)): on the paths in site_maintenance_paths it answers 503 with Retry-After and the W39 page while GET /public/v1/config says maintenance is on, and passes through otherwise. Off by default: nothing changes until the owner turns it on (infra/README.md)."
  type        = bool
  default     = false

  validation {
    condition     = !var.site_maintenance_edge || (try(var.pages_hosts["site"].hostname, null) != null && trimspace(var.api_hostname) != "")
    error_message = "site_maintenance_edge needs the website's custom host (pages_hosts.site) and api_hostname."
  }
}

variable "location_echo_edge" {
  description = "Deploy the location echo Worker on the staging website host, path /__edge-location, behind the website's Access application (MOD-00-OPS-followup-location-headers, P-0340). It answers only the visitor-location headers and request.cf fields, for scripts/edge-location-spoof-test.mjs. Off by default; turn it off again right after the test (infra/README.md)."
  type        = bool
  default     = false

  validation {
    condition     = !var.location_echo_edge || (var.access_header_check_token && try(var.pages_hosts["site"].hostname, null) != null)
    error_message = "location_echo_edge needs access_header_check_token (the website's own Access application and its service token) and pages_hosts.site: the echo is never an open endpoint."
  }
}

variable "site_maintenance_paths" {
  description = "Website paths the maintenance Worker covers, each mapped to its form name as the config's maintenance.exempt_forms names it (e.g. { \"/contact*\" = \"contact\" }). A trailing * covers the paths below. Empty by default: no site form exists yet, so the Worker attaches to nothing. Never list the safety report: it stays open (OD-32), and the Worker passes any exempt form anyway."
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for path, form in var.site_maintenance_paths : startswith(path, "/") && !strcontains(trimsuffix(path, "*"), "*") && can(regex("^[a-z][a-z0-9_]*$", form))])
    error_message = "Each path starts with /, has * at the end only, and maps to a form name in lower case (letters, digits, _)."
  }
}
