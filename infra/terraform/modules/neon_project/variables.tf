variable "name" {
  description = "Neon project name."
  type        = string
}

variable "org_id" {
  description = "Neon organisation id, when the API key belongs to an organisation. Null for a personal account."
  type        = string
  default     = null
}

variable "region_id" {
  description = "Neon region. AWS eu-central-1 (Frankfurt) [TR §4.3], 1MM-ADR-0022."
  type        = string
  default     = "aws-eu-central-1"
}

variable "pg_version" {
  description = "PostgreSQL major version. 16, as in CI and docker-compose.yml."
  type        = number
  default     = 16
}

variable "history_retention_seconds" {
  description = "Point-in-time restore window. 6 hours fits the free plan (GAP-MOD00-41 (f))."
  type        = number
  default     = 21600
}
