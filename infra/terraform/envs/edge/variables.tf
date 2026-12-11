variable "zone_name" {
  description = "Domain of the Cloudflare zone. Owner input."
  type        = string
}

variable "zone_settings" {
  description = "Zone settings to enforce. Recommendation (GAP-MOD00-41 (d)): TLS to the origin verified, HTTPS only, TLS 1.2 or newer."
  type        = map(string)
  default = {
    ssl              = "strict"
    always_use_https = "on"
    min_tls_version  = "1.2"
    tls_1_3          = "on"
  }
}

variable "origin_hosts" {
  description = "API host name per environment, for example { staging = \"<host>\" }. Owner input (GAP-MOD00-13)."
  type        = map(string)
  default     = {}
}

variable "origin_secrets" {
  description = "ORIGIN_SHARED_SECRET per environment. Set only through TF_VAR_origin_secrets, never in a file."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "waf_custom_rules" {
  description = "Zone WAF custom rules (GAP-MOD00-41 (c))."
  type = list(object({
    description = string
    expression  = string
    action      = string
  }))
  default = []
}

variable "visitor_location_headers" {
  description = "Cloudflare's managed transform \"Add visitor location headers\" on the zone (GAP-MOD01-32, GAP-MOD01-58; P-0340). Off by default; the owner turns it on for the spoof test and keeps it on only if the test passes (infra/README.md)."
  type        = bool
  default     = false
}

variable "staff_mail_subdomain" {
  description = "Subdomain of zone_name for the staff test mailbox (GAP-MOD01-55; P-0342), e.g. \"staff.<zone_name>\". Empty (default): no mail routing. Never the zone itself, so its MX records stay as they are."
  type        = string
  default     = ""

  validation {
    condition     = var.staff_mail_subdomain == "" || (endswith(var.staff_mail_subdomain, ".${var.zone_name}") && can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?$", trimsuffix(var.staff_mail_subdomain, ".${var.zone_name}"))))
    error_message = "staff_mail_subdomain is one label under zone_name (e.g. \"staff.<zone_name>\"), never zone_name itself."
  }
}

variable "staff_mail_local_part" {
  description = "Local part of the staff address (GAP-MOD01-55)."
  type        = string
  default     = "admin-c"

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$", var.staff_mail_local_part))
    error_message = "staff_mail_local_part is lower-case letters, digits, dots and hyphens."
  }
}

variable "staff_mail_destination" {
  description = "Where the staff address forwards. Personal data: set only through TF_VAR_staff_mail_destination or the git-ignored terraform.tfvars, never committed. Required when staff_mail_subdomain is set."
  type        = string
  default     = null
  sensitive   = true

  validation {
    condition     = var.staff_mail_destination == null || can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", var.staff_mail_destination))
    error_message = "staff_mail_destination is one e-mail address."
  }
  validation {
    condition     = var.staff_mail_subdomain == "" || var.staff_mail_destination != null
    error_message = "staff_mail_subdomain needs staff_mail_destination (TF_VAR_staff_mail_destination)."
  }
}

