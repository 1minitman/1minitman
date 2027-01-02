variable "account_id" {
  description = "Cloudflare account id that owns the buckets."
  type        = string
}

variable "name_prefix" {
  description = "Prefix that keeps this environment's bucket names apart from every other environment's in the same account [TR §4.4]."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]*-$", var.name_prefix))
    error_message = "Use lower-case letters, digits and hyphens, ending in a hyphen (for example \"staging-\")."
  }
}

variable "jurisdiction" {
  description = "R2 data jurisdiction. Media is stored in the EU [OD-11], 1MM-ADR-0022."
  type        = string
  default     = "eu"
}

variable "quarantine_upload_enabled" {
  description = "Whether the quarantine bucket has its one CORS rule (P-1480). Off by default: no browser can upload."
  type        = bool
  default     = false
}

variable "quarantine_upload_origins" {
  description = "Browser origins allowed to PUT to the quarantine bucket through a presigned URL (P-1480, TRX-1255): the admin console's evidence upload (P-1479). Used only with quarantine_upload_enabled. Nothing else is allowed: PUT only, the two headers the presigned PUT carries, nothing exposed."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for origin in var.quarantine_upload_origins : can(regex("^https://[a-z0-9.-]+$", origin))])
    error_message = "Each origin is https://<host>, with no path, no port and no wildcard."
  }
}
