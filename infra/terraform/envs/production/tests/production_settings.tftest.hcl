# Plan-level tests of the production root with every provider mocked: no account, no
# credentials, no state, nothing created. Run from this folder:
#   terraform init -backend=false && terraform test
# They hold what makes this root production (P-1136, MOD-19-OPS-01): no Cloudflare Access and no
# staging-only Worker, Pages live from the `production` branch, APP_ENV production on both
# services, backups wrapped by KMS, no setting production refuses among the plain variables, and
# a bucket prefix of its own.

mock_provider "cloudflare" {}
mock_provider "neon" {}
mock_provider "upstash" {}
mock_provider "railway" {}

variables {
  cloudflare_account_id          = "00000000000000000000000000000000"
  zone_name                      = "example.org"
  api_hostname                   = "api.example.org"
  bucket_prefix                  = "production-"
  neon_history_retention_seconds = 604800
  origin_check_subdomain         = "example-production-origin"
  aws_region                     = "eu-west-1"
  kms_key_arn                    = "arn:aws:kms:eu-west-1:000000000000:key/00000000-0000-0000-0000-000000000000"
  pages_hosts = {
    site  = { hostname = "example.org" }
    admin = { hostname = "admin.example.org" }
    web   = { hostname = "app.example.org" }
  }
}

run "no_access_and_no_staging_only_worker" {
  command = plan

  assert {
    condition = alltrue([
      for word in ["access_app", "zero_trust", "location_echo", "location-echo"] :
      !strcontains(file("${path.module}/main.tf"), word)
    ])
    error_message = "Production declares no Cloudflare Access application and no location echo Worker: its apps are public, and the echo is staging's test tool."
  }
  assert {
    condition = alltrue([
      for word in ["variable \"access_", "variable \"location_echo", "variable \"backup_public_key"] :
      !strcontains(file("${path.module}/variables.tf"), word)
    ])
    error_message = "Production has no Access, location echo or backup public key variable."
  }
  assert {
    condition     = length(cloudflare_workers_script.site_maintenance) == 0
    error_message = "The website maintenance Worker is off by default."
  }
}

run "pages_live_from_the_production_branch" {
  command = plan

  assert {
    condition     = local.pages_branch == "production"
    error_message = "The Pages projects take their live deployment from the `production` branch, the branch deploy.yml uploads from."
  }
}

run "app_env_production_on_both_services" {
  command = plan

  assert {
    condition     = local.api_variables["APP_ENV"] == "production" && local.worker_variables["APP_ENV"] == "production"
    error_message = "APP_ENV is production on the api and the worker (the worker defaults to local without it)."
  }
  assert {
    condition = alltrue([
      for name in ["ADMIN_CONSOLE_ORIGIN", "PUBLIC_SITE_URL", "PUBLIC_API_URL", "R2_BUCKET_I18N_SNAPSHOTS", "AWS_REGION", "AWS_KMS_KEY_ID"] :
      contains(keys(local.api_variables), name) && contains(keys(local.worker_variables), name)
    ])
    error_message = "Both services get the link bases, the snapshots bucket and the KMS key's region and ARN."
  }
  assert {
    condition     = local.worker_variables["AWS_KMS_KEY_ID"] == var.kms_key_arn && local.worker_variables["AWS_REGION"] == var.aws_region
    error_message = "AWS_KMS_KEY_ID and AWS_REGION come from kms_key_arn and aws_region."
  }
  assert {
    condition     = local.api_variables["PUBLIC_API_URL"] == "https://api.example.org"
    error_message = "PUBLIC_API_URL is the API's public host."
  }
}

run "backups_wrapped_by_kms" {
  command = plan

  assert {
    condition     = local.worker_variables["BACKUP_ENCRYPTION"] != "keypair"
    error_message = "The worker refuses BACKUP_ENCRYPTION=keypair in production."
  }
  assert {
    condition     = local.worker_variables["BACKUP_ENCRYPTION"] == "kms"
    error_message = "Production backups are wrapped by the KMS key."
  }
}

run "no_refused_setting_among_the_plain_variables" {
  command = plan

  assert {
    condition = alltrue([
      for name in ["FIELD_ENCRYPTION_KEY", "BACKUP_PUBLIC_KEY", "BACKUP_PRIVATE_KEY", "SIM_SWAP_SIGNAL", "PWNED_RANGE_URL"] :
      !contains(keys(local.api_variables), name) && !contains(keys(local.worker_variables), name)
    ])
    error_message = "FIELD_ENCRYPTION_KEY, BACKUP_PUBLIC_KEY, BACKUP_PRIVATE_KEY, SIM_SWAP_SIGNAL and PWNED_RANGE_URL are never set by Terraform in production."
  }
}

run "buckets_carry_the_production_prefix" {
  command = plan

  assert {
    condition     = alltrue([for name in values(module.r2.bucket_names) : startswith(name, "production-")])
    error_message = "Every production bucket name starts with the production prefix."
  }
  assert {
    condition     = local.api_variables["R2_BUCKET_BACKUPS"] == "production-backups"
    error_message = "The services are given the production buckets."
  }
}

run "staging_prefix_is_refused" {
  command = plan

  variables {
    bucket_prefix = "staging-"
  }

  expect_failures = [var.bucket_prefix]
}

run "kms_key_in_another_region_is_refused" {
  command = plan

  variables {
    aws_region = "eu-central-1"
  }

  expect_failures = [var.kms_key_arn]
}
