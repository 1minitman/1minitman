variable "account_id" {
  description = "Cloudflare account id. Zero Trust must be enabled on it once by hand (team name, Free plan)."
  type        = string
}

variable "name" {
  description = "Name of the Access application."
  type        = string
}

variable "destinations" {
  description = "Public hosts (and wildcards such as *.<project>.pages.dev) that Access protects."
  type        = list(string)

  validation {
    condition     = length(var.destinations) > 0
    error_message = "Give at least one destination."
  }
}

variable "allowed_emails" {
  description = "E-mail addresses allowed through. Personal data: set in terraform.tfvars only, never committed."
  type        = list(string)
  default     = []
}

variable "allowed_email_domains" {
  description = "E-mail domains whose addresses are allowed through (for example the company domain)."
  type        = list(string)
  default     = []
}

variable "session_duration" {
  description = "How long a sign-in lasts before Access asks again."
  type        = string
  default     = "24h"
}
