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

