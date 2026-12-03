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

resource "cloudflare_zero_trust_access_application" "this" {
  account_id       = var.account_id
  name             = var.name
  type             = "self_hosted"
  session_duration = var.session_duration

  destinations = [for uri in var.destinations : { type = "public", uri = uri }]

  policies = [{
    id         = cloudflare_zero_trust_access_policy.allow.id
    precedence = 1
  }]

  # Hardening the Access cookie (CF_Authorization): not readable by scripts, sent first-party only.
  http_only_cookie_attribute = true
  same_site_cookie_attribute = "lax"
  app_launcher_visible       = false
}
