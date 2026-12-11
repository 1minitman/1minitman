# Plan-level tests of the module with a mocked provider: no account, no credentials, nothing
# created. Run from this module's folder: terraform init -backend=false && terraform test

mock_provider "cloudflare" {}

variables {
  account_id     = "00000000000000000000000000000000"
  name           = "test application"
  destinations   = ["site.example.org"]
  allowed_emails = ["someone@example.org"]
}

run "no_token_by_default" {
  command = plan

  assert {
    condition     = length(cloudflare_zero_trust_access_service_token.reader) == 0
    error_message = "No service token may exist unless service_token_name is set."
  }
  assert {
    condition     = length(cloudflare_zero_trust_access_policy.service_token) == 0
    error_message = "No Service Auth policy may exist unless service_token_name is set."
  }
  assert {
    condition     = length(cloudflare_zero_trust_access_application.this[0].policies) == 1
    error_message = "Without a token the application has the allow-list policy alone."
  }
  assert {
    condition     = output.has_service_token == false
    error_message = "has_service_token must be false by default."
  }
}

run "token_adds_one_service_auth_policy" {
  command = plan

  variables {
    service_token_name = "header-check"
  }

  assert {
    condition     = length(cloudflare_zero_trust_access_service_token.reader) == 1
    error_message = "One service token is created."
  }
  assert {
    condition     = cloudflare_zero_trust_access_policy.service_token[0].decision == "non_identity"
    error_message = "The token's policy is a Service Auth policy (non_identity)."
  }
  assert {
    condition     = length(cloudflare_zero_trust_access_application.this[0].policies) == 2
    error_message = "The application has the allow list and the token's policy."
  }
  assert {
    condition     = output.has_service_token && output.destinations == tolist(["site.example.org"])
    error_message = "The outputs the root's reach check reads must say what the module did."
  }
}

run "without_the_application_the_token_and_policies_stay" {
  command = plan

  variables {
    service_token_name = "reader"
    create_application = false
  }

  assert {
    condition     = length(cloudflare_zero_trust_access_application.this) == 0 && output.has_application == false
    error_message = "With create_application false there is no application."
  }
  assert {
    condition     = length(cloudflare_zero_trust_access_service_token.reader) == 1 && length(cloudflare_zero_trust_access_policy.service_token) == 1
    error_message = "The token and its policy stay while the application is left out."
  }
}
