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

