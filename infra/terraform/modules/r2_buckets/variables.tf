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
