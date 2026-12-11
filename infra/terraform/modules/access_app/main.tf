# Cloudflare Access in front of non-public hosts (MOD-00-OPS-04 staging protection, [WEB §7],
# GAP-MOD00-44 (e)). Zero Trust Free covers up to 50 users at no cost. Sign-in is Cloudflare's
# one-time PIN by e-mail, available without configuring an identity provider. The allow list
# comes from the root's uncommitted terraform.tfvars: no address is ever in the repository.

resource "cloudflare_zero_trust_access_policy" "allow" {
  account_id       = var.account_id
  name             = "${var.name} allow list"
  decision         = "allow"
  session_duration = var.session_duration

  include = concat(
    # One shape for both kinds, so the two lists concatenate.
    [for email in var.allowed_emails : { email = { email = email }, email_domain = null }],
    [for domain in var.allowed_email_domains : { email = null, email_domain = { domain = domain } }],
  )

  lifecycle {
    precondition {
      condition     = length(var.allowed_emails) + length(var.allowed_email_domains) > 0
      error_message = "Access needs at least one allowed e-mail address or e-mail domain (access_allowed_emails, access_allowed_email_domains)."
    }
  }
}

# A service token for an automated reader that cannot sign in by e-mail: the deploy's header
# check (`check:deployed-headers`, MOD-00-OPS-03 follow-up). Off unless service_token_name is
# set. The token gets through with a Service Auth policy (decision "non_identity"): Access checks
# the two request headers and asks for no sign-in. The token passes Access on every destination
# of this application and on everything served under those hosts, so give it an application of
# its own that lists only the hosts the reader needs: never one that also covers a host with
# more behind it (the console host forwards /admin/v1 to the API). The client secret is shown
# once, at creation, and is kept in the Terraform state: read it from the sensitive output and
# store it as a CI secret.
resource "cloudflare_zero_trust_access_service_token" "reader" {
  count = var.service_token_name == null ? 0 : 1

  account_id = var.account_id
  name       = var.service_token_name
  duration   = var.service_token_duration
}

resource "cloudflare_zero_trust_access_policy" "service_token" {
  count = var.service_token_name == null ? 0 : 1

  account_id = var.account_id
  name       = "${var.name} service token ${var.service_token_name}"
  decision   = "non_identity"

  include = [{
    service_token = { token_id = cloudflare_zero_trust_access_service_token.reader[0].id }
  }]
}

# create_application = false leaves out the application alone (its policies and any token stay),
# for one step of a handover in which another application releases these hosts first.
resource "cloudflare_zero_trust_access_application" "this" {
  count = var.create_application ? 1 : 0

  account_id       = var.account_id
  name             = var.name
  type             = "self_hosted"
  session_duration = var.session_duration

  destinations = [for uri in var.destinations : { type = "public", uri = uri }]

  policies = concat(
    [{
      id         = cloudflare_zero_trust_access_policy.allow.id
      precedence = 1
    }],
    [for policy in cloudflare_zero_trust_access_policy.service_token : {
      id         = policy.id
      precedence = 2
    }],
  )

  # Hardening the Access cookie (CF_Authorization): not readable by scripts, sent first-party only.
  http_only_cookie_attribute = true
  same_site_cookie_attribute = "lax"
  app_launcher_visible       = false
}

# The application had no count before create_application: keep its state, do not replace it.
moved {
  from = cloudflare_zero_trust_access_application.this
  to   = cloudflare_zero_trust_access_application.this[0]
}
