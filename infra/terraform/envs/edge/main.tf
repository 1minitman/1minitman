# Zone-wide edge configuration, shared by every environment in the zone (one root per zone).
# Per-environment resources are in envs/<env>.

data "cloudflare_zone" "this" {
  filter = {
    name = var.zone_name
  }
}

module "edge" {
  source = "../../modules/cloudflare_edge"

  zone_id          = data.cloudflare_zone.this.zone_id
  zone_settings    = var.zone_settings
  origin_hosts     = var.origin_hosts
  origin_secrets   = var.origin_secrets
  waf_custom_rules = var.waf_custom_rules

  visitor_location_headers = var.visitor_location_headers
  account_id               = data.cloudflare_zone.this.account.id
  staff_mail_subdomain     = var.staff_mail_subdomain
  staff_mail_local_part    = var.staff_mail_local_part
  staff_mail_destination   = var.staff_mail_destination
}
