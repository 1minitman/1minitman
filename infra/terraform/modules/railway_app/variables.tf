variable "project_name" {
  description = "Railway project name, one project per environment (MOD-00 §4.3 rule 13)."
  type        = string
}

variable "environment_name" {
  description = "Name of the project's only Railway environment (for example staging)."
  type        = string
}

variable "workspace_id" {
  description = "Railway workspace id; needed only when RAILWAY_TOKEN reaches several workspaces. Owner input."
  type        = string
  default     = null
}

variable "region" {
  description = "Railway region of both services. EU West [OD-11]."
  type        = string
}

variable "num_replicas" {
  description = "Replicas of the api service in the region. 1 unless the environment asks for more (production: railway_replicas)."
  type        = number
  default     = 1

  validation {
    condition     = var.num_replicas >= 1 && floor(var.num_replicas) == var.num_replicas
    error_message = "num_replicas is a whole number, at least 1."
  }
}

# P-1270 (TRX-1044): the worker does not scale with the api. Its loops are written for one worker
# (P-1269 lists which would run twice); a second replica is a separate, deliberate choice.
variable "worker_num_replicas" {
  description = "Replicas of the worker service in the region. 1 unless the environment asks for more (production: railway_worker_replicas)."
  type        = number
  default     = 1

  validation {
    condition     = var.worker_num_replicas >= 1 && floor(var.worker_num_replicas) == var.worker_num_replicas
    error_message = "worker_num_replicas is a whole number, at least 1."
  }
}

variable "api_hostname" {
  description = "Public API host name (proxied by Cloudflare), attached to the api service as a custom domain."
  type        = string
}

variable "api_port" {
  description = "Port the API listens on (API_PORT); the custom and service domains route to it."
  type        = number
  default     = 4000
}

variable "origin_check_subdomain" {
  description = "Subdomain of the api service's own Railway domain, used only by the smoke check to prove the origin refuses direct calls (MOD-00 API gate item 6)."
  type        = string
}

variable "api_variables" {
  description = "Plain (non-secret) variables of the api service. Secrets are set by hand as sealed variables, never here."
  type        = map(string)
  default     = {}
}

variable "worker_variables" {
  description = "Plain (non-secret) variables of the worker service. Secrets are set by hand as sealed variables, never here."
  type        = map(string)
  default     = {}
}
