# Plan-level tests of the staging root with every provider mocked: no account, no credentials,
# no state, nothing created. Run from this folder:
#   terraform init -backend=false && terraform test
# The CMS preview project (P-1444, TRX-1203, TRX-1219): 1minitman-staging-site-preview exists, its
# hosts are behind the shared Access application, the API gets its origin as CMS_PREVIEW_ORIGIN,
# and that origin is not a CORS origin (the preview reads the API server-side only).

mock_provider "cloudflare" {
  # The pages.dev host is known only after apply; at plan, the mock gives it now.
  mock_resource "cloudflare_pages_project" {
    override_during = plan

    defaults = {
      subdomain = "project.pages.dev"
    }
  }
}
mock_provider "neon" {}
mock_provider "upstash" {}
mock_provider "railway" {}

variables {
  cloudflare_account_id = "00000000000000000000000000000000"
  zone_name             = "example.org"
  api_hostname          = "api.staging.example.org"
  access_allowed_emails = ["someone@example.org"]
  pages_hosts = {
    site           = { hostname = "staging.example.org" }
    admin          = { hostname = "admin.staging.example.org" }
    web            = { hostname = "app.staging.example.org" }
    "site-preview" = { hostname = "preview.staging.example.org" }
  }
}

run "preview_project_behind_access" {
  command = plan

  assert {
    condition     = module.pages.names["site-preview"] == "1minitman-staging-site-preview"
    error_message = "The preview project is 1minitman-staging-site-preview (TRX-1203)."
  }
  assert {
    condition     = contains(local.shared_access_hosts, "preview.staging.example.org")
    error_message = "The preview project's custom host is in the shared Access application."
  }
  assert {
    condition     = local.cms_preview_origin == "https://preview.staging.example.org"
    error_message = "CMS_PREVIEW_ORIGIN is the preview project's first origin, its custom host."
  }
  assert {
    condition     = !contains(local.browser_origins, "https://preview.staging.example.org")
    error_message = "The preview origin is not a CORS origin: the preview reads the API server-side."
  }
  assert {
    condition     = contains(local.browser_origins, "https://staging.example.org") && contains(local.browser_origins, "https://admin.staging.example.org") && contains(local.browser_origins, "https://app.staging.example.org")
    error_message = "The three browser apps keep their CORS origins."
  }
}

run "preview_without_a_custom_host" {
  command = plan

  variables {
    pages_hosts = {
      site = { hostname = "staging.example.org" }
    }
  }

  assert {
    condition     = local.cms_preview_origin == "https://project.pages.dev"
    error_message = "Without a custom host, CMS_PREVIEW_ORIGIN is the preview project's pages.dev host, which the shared application covers with every preview under it."
  }
}

run "unknown_pages_host_key_is_refused" {
  command = plan

  variables {
    pages_hosts = {
      preview = { hostname = "preview.staging.example.org" }
    }
  }

  expect_failures = [var.pages_hosts]
}
