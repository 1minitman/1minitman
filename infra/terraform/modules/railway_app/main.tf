# The api and worker services on Railway (MOD-00-OPS-02, [OD-11]). This module creates the project,
# the services with their build and deploy settings, the domains and the plain variables. Railway no
# longer lets a new service use Config as Code (railway.json), so the settings live here: the
# Dockerfile path and restart policy on the service, the image's SERVICE build argument through a
# service variable of the same name (the Dockerfile declares `ARG SERVICE`). The variable
# RAILWAY_DOCKERFILE_PATH is not used: on 3 Dec 2026 `railway up` ignored it and looked for
# ./Dockerfile until the service's own Dockerfile path was set. Secrets are never written here: Terraform state is not
# the place for them and the provider cannot mark a variable sealed, so the owner sets each one
# by hand as a sealed variable (infra/README.md, "Railway").
#
# No source repository is connected: deploys come from CI (MOD-00-OPS-03), after the gated
# migration, never from Railway watching a branch.

resource "railway_project" "this" {
  name           = var.project_name
  description    = "1minitman ${var.environment_name}, managed by Terraform"
  workspace_id   = var.workspace_id
  private        = true
  has_pr_deploys = false

  default_environment = {
    name = var.environment_name
  }
}

locals {
  environment_id = railway_project.this.default_environment.id
  api_regions    = [{ region = var.region, num_replicas = var.num_replicas }]
  worker_regions = [{ region = var.region, num_replicas = var.worker_num_replicas }]

  # One Dockerfile for both services. Railway passes service variables to the build as arguments
  # the Dockerfile declares with ARG.
  dockerfile_path = "infra/docker/service.Dockerfile"
  api_build       = { SERVICE = "api" }
  worker_build    = { SERVICE = "worker" }
}

resource "railway_service" "api" {
  name                       = "api"
  dockerfile_path            = local.dockerfile_path
  project_id                 = railway_project.this.id
  regions                    = local.api_regions
  restart_policy_type        = "ON_FAILURE"
  restart_policy_max_retries = 5
}

resource "railway_service" "worker" {
  name                       = "worker"
  dockerfile_path            = local.dockerfile_path
  project_id                 = railway_project.this.id
  regions                    = local.worker_regions
  restart_policy_type        = "ON_FAILURE"
  restart_policy_max_retries = 5
}

# The host name members and clients use; Cloudflare proxies it and adds X-Origin-Secret.
resource "railway_custom_domain" "api" {
  domain         = var.api_hostname
  environment_id = local.environment_id
  service_id     = railway_service.api.id
  target_port    = var.api_port
}

# A direct address of the origin. The origin lock answers every request here with 404, which is
# what the smoke check proves; nothing else uses it.
resource "railway_service_domain" "api_origin" {
  subdomain      = var.origin_check_subdomain
  environment_id = local.environment_id
  service_id     = railway_service.api.id
  target_port    = var.api_port
}

resource "railway_variable" "api" {
  for_each = merge(var.api_variables, local.api_build)

  environment_id = local.environment_id
  service_id     = railway_service.api.id
  name           = each.key
  value          = each.value
}

resource "railway_variable" "worker" {
  for_each = merge(var.worker_variables, local.worker_build)

  environment_id = local.environment_id
  service_id     = railway_service.worker.id
  name           = each.key
  value          = each.value
}
