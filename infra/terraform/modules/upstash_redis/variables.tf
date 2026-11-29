variable "name" {
  description = "Upstash database name."
  type        = string
}

variable "primary_region" {
  description = "Primary region. eu-central-1 (Frankfurt) [TR §4.3], 1MM-ADR-0022."
  type        = string
  default     = "eu-central-1"
}
