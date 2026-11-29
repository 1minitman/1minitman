variable "account_id" {
  description = "Cloudflare account id."
  type        = string
}

variable "production_branch" {
  description = "Branch whose uploads become the project's live deployment; any other branch name gives a preview deployment."
  type        = string
}

variable "projects" {
  description = "Pages projects by app key (site, admin, web): project name, and optionally a custom host with the id of the zone that holds it."
  type = map(object({
    name     = string
    hostname = optional(string)
    zone_id  = optional(string)
  }))

  validation {
    condition     = alltrue([for project in values(var.projects) : project.hostname == null || project.zone_id != null])
    error_message = "A project with a hostname needs the zone_id of the zone that holds it."
  }

  validation {
    condition     = alltrue([for project in values(var.projects) : can(regex("^[a-z0-9][a-z0-9-]{0,57}$", project.name))])
    error_message = "Pages project names are lowercase letters, digits and dashes, at most 58 characters."
  }
}
