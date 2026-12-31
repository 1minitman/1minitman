# Plan-level test of the Railway module with the provider mocked: no account, no credentials, no
# state, nothing created. Run from this folder:
#   terraform init -backend=false && terraform test
# The module's num_replicas input (P-1136) defaults to 1 and staging does not pass it, so each
# staging service keeps one replica; envs/production sets it from railway_replicas. P-1270: it sets
# the api only; the worker has its own worker_num_replicas (default 1, production:
# railway_worker_replicas), so the worker never scales with the api by accident.

mock_provider "railway" {}

run "one_replica_by_default" {
  command = plan

  module {
    source = "../../modules/railway_app"
  }

  variables {
    project_name           = "1minitman-staging"
    environment_name       = "staging"
    region                 = "europe-west4-drams3a"
    api_hostname           = "api.staging.example.org"
    origin_check_subdomain = "minitman-staging-origin"
  }

  assert {
    condition     = alltrue([for r in concat(tolist(railway_service.api.regions), tolist(railway_service.worker.regions)) : r.num_replicas == 1 && r.region == "europe-west4-drams3a"])
    error_message = "Without num_replicas each service has one replica in its region: staging's plan is unchanged."
  }
}

run "replicas_from_the_input" {
  command = plan

  module {
    source = "../../modules/railway_app"
  }

  variables {
    project_name           = "1minitman-staging"
    environment_name       = "staging"
    region                 = "europe-west4-drams3a"
    api_hostname           = "api.staging.example.org"
    origin_check_subdomain = "minitman-staging-origin"
    num_replicas           = 2
  }

  assert {
    condition     = alltrue([for r in tolist(railway_service.api.regions) : r.num_replicas == 2])
    error_message = "num_replicas sets the api's replicas."
  }

  assert {
    condition     = alltrue([for r in tolist(railway_service.worker.regions) : r.num_replicas == 1])
    error_message = "P-1270: the worker keeps one replica when only the api's count is raised."
  }
}

run "worker_replicas_from_their_own_input" {
  command = plan

  module {
    source = "../../modules/railway_app"
  }

  variables {
    project_name           = "1minitman-staging"
    environment_name       = "staging"
    region                 = "europe-west4-drams3a"
    api_hostname           = "api.staging.example.org"
    origin_check_subdomain = "minitman-staging-origin"
    worker_num_replicas    = 2
  }

  assert {
    condition     = alltrue([for r in tolist(railway_service.worker.regions) : r.num_replicas == 2]) && alltrue([for r in tolist(railway_service.api.regions) : r.num_replicas == 1])
    error_message = "worker_num_replicas sets the worker's replicas only."
  }
}

run "zero_worker_replicas_is_refused" {
  command = plan

  module {
    source = "../../modules/railway_app"
  }

  variables {
    project_name           = "1minitman-staging"
    environment_name       = "staging"
    region                 = "europe-west4-drams3a"
    api_hostname           = "api.staging.example.org"
    origin_check_subdomain = "minitman-staging-origin"
    worker_num_replicas    = 0
  }

  expect_failures = [var.worker_num_replicas]
}

run "zero_replicas_is_refused" {
  command = plan

  module {
    source = "../../modules/railway_app"
  }

  variables {
    project_name           = "1minitman-staging"
    environment_name       = "staging"
    region                 = "europe-west4-drams3a"
    api_hostname           = "api.staging.example.org"
    origin_check_subdomain = "minitman-staging-origin"
    num_replicas           = 0
  }

  expect_failures = [var.num_replicas]
}
