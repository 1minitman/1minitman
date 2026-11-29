# The api and worker services on Railway (MOD-00-OPS-02, [OD-11]). Build and deploy settings live
# in the config files infra/railway/*.json; this module only creates the project, the services,
# the domains and the plain variables. Secrets are never written here: Terraform state is not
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
  regions        = [{ region = var.region, num_replicas = 1 }]
}

resource "railway_service" "api" {
  name        = "api"
  project_id  = railway_project.this.id
  config_path = "infra/railway/api.json"
  regions     = local.regions
}

resource "railway_service" "worker" {
  name        = "worker"
  project_id  = railway_project.this.id
  config_path = "infra/railway/worker.json"
  regions     = local.regions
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
  for_each = var.api_variables

  environment_id = local.environment_id
  service_id     = railway_service.api.id
  name           = each.key
  value          = each.value
}

resource "railway_variable" "worker" {
  for_each = var.worker_variables

  environment_id = local.environment_id
  service_id     = railway_service.worker.id
  name           = each.key
  value          = each.value
}
