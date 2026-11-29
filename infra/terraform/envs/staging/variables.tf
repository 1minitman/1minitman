variable "cloudflare_account_id" {
  description = "Cloudflare account id (GitHub secret CLOUDFLARE_ACCOUNT_ID). Set through TF_VAR_cloudflare_account_id."
  type        = string
}

variable "zone_name" {
  description = "Domain of the Cloudflare zone that holds the staging host names. Owner input."
  type        = string
}

variable "api_hostname" {
  description = "Staging API host name, a full name inside zone_name. Owner input (GAP-MOD00-13)."
  type        = string
}

variable "api_origin_target" {
  description = "CNAME target Railway gives the staging api service's custom domain (OPS-02). Null until it exists; the record is then not created."
  type        = string
  default     = null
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
