variable "zone_id" {
  description = "Cloudflare zone id."
  type        = string
}

variable "zone_settings" {
  description = "Zone settings to enforce, setting id to value. Applies to every host in the zone."
  type        = map(string)
}

variable "origin_hosts" {
  description = "API host name per environment (for example { staging = \"<host>\" }). Requests to each host get the X-Origin-Secret header on their way to the origin (GAP-MOD00-37 (a))."
  type        = map(string)
  default     = {}
}

variable "origin_secrets" {
  description = "ORIGIN_SHARED_SECRET per environment, same keys as origin_hosts. At least 32 characters."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "waf_custom_rules" {
  description = "Zone WAF custom rules. Empty until a source gives the rules (GAP-MOD00-41 (c)); the free plan allows five."
  type = list(object({
    description = string
    expression  = string
    action      = string
  }))
  default = []

  validation {
    condition     = length(var.waf_custom_rules) <= 5
    error_message = "The Cloudflare free plan allows at most five custom rules [OD-06]."
  }
}

variable "visitor_location_headers" {
  description = "Turn on the managed request transform \"Add visitor location headers\" for the whole zone (GAP-MOD01-32). Off by default."
  type        = bool
  default     = false
}

variable "account_id" {
  description = "Cloudflare account id; needed only for staff mail routing (the destination address is account-wide)."
  type        = string
  default     = null
}

variable "staff_mail_subdomain" {
  description = "Subdomain of the zone that receives the staff address (GAP-MOD01-55), e.g. \"staff.<zone>\". Empty (default): no mail routing."
  type        = string
  default     = ""
}

variable "staff_mail_local_part" {
  description = "Local part of the staff address on staff_mail_subdomain."
  type        = string
  default     = "admin-c"
}

variable "staff_mail_destination" {
  description = "Where the staff address forwards. Personal data: set only through TF_VAR_staff_mail_destination or the git-ignored terraform.tfvars, never committed."
  type        = string
  default     = null
  sensitive   = true
}

