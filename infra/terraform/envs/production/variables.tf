variable "cloudflare_account_id" {
  description = "Cloudflare account id (GitHub secret CLOUDFLARE_ACCOUNT_ID). Set through TF_VAR_cloudflare_account_id."
  type        = string
}

variable "zone_name" {
  description = "Domain of the Cloudflare zone that holds the production API host. Owner input (D1)."
  type        = string
}

variable "api_hostname" {
  description = "Production API host name, a full name inside zone_name. Owner input (D2)."
  type        = string
}

variable "bucket_prefix" {
  description = "Prefix of the production R2 bucket names, for example \"production-\". No default: the owner chooses it (D6), and it is never staging's."
  type        = string

  validation {
    condition     = !startswith(var.bucket_prefix, "staging-")
    error_message = "bucket_prefix must not be staging's (\"staging-\"): production shares no bucket with any other environment [TR §4.4]."
  }
}

variable "neon_org_id" {
  description = "Neon organisation id when the API key belongs to an organisation; null for a personal account. Owner input."
  type        = string
  default     = null
}

variable "neon_history_retention_seconds" {
  description = "Neon point-in-time restore window, in seconds. No default: it follows the Neon plan the owner chooses for the recovery point objective (D5, D15)."
  type        = number

  validation {
    condition     = var.neon_history_retention_seconds > 0 && floor(var.neon_history_retention_seconds) == var.neon_history_retention_seconds
    error_message = "neon_history_retention_seconds is a whole number of seconds above 0."
  }
}

variable "railway_workspace_id" {
  description = "Railway workspace id; needed only when RAILWAY_TOKEN reaches several workspaces. Owner input."
  type        = string
  default     = null
}

variable "railway_region" {
  description = "Railway region of the api and worker services: EU West (Amsterdam) [OD-11]. Owner input (D3)."
  type        = string
  default     = "europe-west4-drams3a"
}

variable "railway_replicas" {
  description = "Replicas of the api service in railway_region. Owner input (D4)."
  type        = number
  default     = 1

  validation {
    condition     = var.railway_replicas >= 1 && floor(var.railway_replicas) == var.railway_replicas
    error_message = "railway_replicas is a whole number, at least 1."
  }
}

variable "railway_worker_replicas" {
  description = "Replicas of the worker service in railway_region; 1 unless chosen deliberately (P-1270, P-1269). Owner input (D4)."
  type        = number
  default     = 1

  validation {
    condition     = var.railway_worker_replicas >= 1 && floor(var.railway_worker_replicas) == var.railway_worker_replicas
    error_message = "railway_worker_replicas is a whole number, at least 1."
  }
}

variable "origin_check_subdomain" {
  description = "Subdomain of the api service's own Railway domain (<subdomain>.up.railway.app), used only to prove the origin refuses direct calls. Railway subdomains are global, so the owner names it. Owner input."
  type        = string
}

variable "railway_domain_verification" {
  description = "Create the TXT record Railway asks for to verify the api custom domain."
  type        = bool
  default     = true
}

variable "cors_allowed_origins" {
  description = "Extra browser origins allowed to call the production API. The Pages origins of site, admin and web (custom host and pages.dev host) are added by Terraform (MOD-00-OPS-04)."
  type        = list(string)
  default     = []
}

variable "aws_region" {
  description = "AWS region of the KMS key: AWS_REGION of both services. Owner input (D8)."
  type        = string
}

variable "kms_key_arn" {
  description = "ARN of the KMS key that wraps field data keys and backup data keys: AWS_KMS_KEY_ID of both services (TRX-011, 1MM-ADR-0083). Not a secret. The key is created by the owner; this root has no AWS provider. Owner input (D8)."
  type        = string

  validation {
    condition     = can(regex("^arn:aws:kms:[a-z0-9-]+:[0-9]{12}:(key|alias)/.+$", var.kms_key_arn)) && try(split(":", var.kms_key_arn)[3], "") == var.aws_region
    error_message = "kms_key_arn is a KMS key or alias ARN in aws_region."
  }
}

variable "pages_hosts" {
  description = "Custom host per Pages app (site, admin, web), each a full name in zone_name or in the zone named by zone_name inside the entry. All three are required in production. Owner input (D2, D10)."
  type = map(object({
    hostname  = string
    zone_name = optional(string)
  }))

  validation {
    condition     = alltrue([for app in keys(var.pages_hosts) : contains(["site", "admin", "web"], app)])
    error_message = "pages_hosts keys are site, admin and web."
  }

  validation {
    condition     = alltrue([for app in ["site", "admin", "web"] : contains(keys(var.pages_hosts), app)])
    error_message = "Production needs a custom host for each of site, admin and web."
  }
}

variable "mail_dns_records" {
  description = "DNS records of the sending domain, copied from the Resend dashboard (Domains, the domain, DNS records), plus the DMARC record (MOD-11-OPS-01). All public values. Names are full names inside zone_name; the map key is any label. Owner input (D14)."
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
  description = "EMAIL_FROM of the api and worker services: \"Name <address@domain>\" on the domain verified at Resend (MOD-11-OPS-01). Not a secret. Owner input (D14)."
  type        = string
  default     = null
}

variable "termii_sender_id" {
  description = "TERMII_SENDER_ID of the api and worker services: the sender name approved at Termii (MOD-11-OPS-01). Not a secret. Owner input (D14)."
  type        = string
  default     = null
}

variable "termii_base_url" {
  description = "TERMII_BASE_URL of the api and worker services: the account's own API base URL from the Termii dashboard (MOD-11-OPS-01). Not a secret. Owner input (D14)."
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
  description = "ORIGIN_SHARED_SECRET for the admin edge and maintenance Workers, which send it as X-Origin-Secret: the zone's Transform Rule does not reach a Worker's same-zone subrequest. The same value as Railway's ORIGIN_SHARED_SECRET and TF_VAR_origin_secrets.production in envs/edge. At least 32 characters. Needed whenever a Worker is on. Owner input."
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
    condition     = !var.site_maintenance_edge || trimspace(var.api_hostname) != ""
    error_message = "site_maintenance_edge needs api_hostname."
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

variable "quarantine_upload_origins" {
  description = "Browser origins allowed to PUT privacy-request evidence to the quarantine bucket (P-1480): the production console's origin, set by the owner at launch. Empty: no CORS rule."
  type        = list(string)
  default     = []
}
