# Cloudflare Pages projects for the static apps (MOD-00-OPS-04, GAP-MOD00-44). Each project is a
# Direct Upload project: no `source` block, so Cloudflare never builds and never reads the
# repository. GitHub Actions builds the app and uploads `dist/` with `wrangler pages deploy`
# (.github/workflows/deploy-environment.yml and preview.yml). Build-time settings (VITE_*,
# PUBLIC_*) are therefore GitHub environment variables, not Pages settings.

resource "cloudflare_pages_project" "this" {
  for_each = var.projects

  account_id        = var.account_id
  name              = each.value.name
  production_branch = var.production_branch
}

# A custom host is optional per project: without one, the project answers on
# <subdomain>.pages.dev only (still behind Access, see envs/staging).
resource "cloudflare_pages_domain" "this" {
  for_each = { for key, project in var.projects : key => project if project.hostname != null }

  account_id   = var.account_id
  project_name = cloudflare_pages_project.this[each.key].name
  name         = each.value.hostname
}

# Pages issues the certificate once the host resolves to the project. A domain added through the
# API gets no record by itself, so Terraform writes it, proxied like every other host [TR §4.3].
resource "cloudflare_dns_record" "this" {
  for_each = { for key, project in var.projects : key => project if project.hostname != null }

  zone_id = each.value.zone_id
  name    = each.value.hostname
  type    = "CNAME"
  content = cloudflare_pages_project.this[each.key].subdomain
  proxied = true
  ttl     = 1
  comment = "${each.value.name} (Cloudflare Pages), managed by Terraform"

  depends_on = [cloudflare_pages_domain.this]
}
