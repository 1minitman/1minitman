# Plan-level tests of staff mail routing (P-0342, GAP-MOD01-55) with the provider mocked: no
# account, no credentials, no state. Run from this folder: terraform init -backend=false && terraform test
# They hold that routing is off by default, that it only ever adds records on a subdomain of the
# zone (never the zone, so its MX records stay), that the one rule forwards the one staff address,
# and that no `cloudflare_email_routing_dns` resource exists in envs/edge or its module: that
# resource's destroy disables Email Routing for the whole zone (P-0360).

mock_provider "cloudflare" {}

variables {
  zone_name = "example.org"
}

run "off_by_default" {
  command = plan

  assert {
    condition     = length(module.edge.staff_mail_resources) == 0
    error_message = "Without a subdomain there is no mail routing."
  }
  assert {
    condition     = length(module.edge.staff_mail_records) == 0
    error_message = "Without a subdomain there are no mail records."
  }
}

run "no_zone_wide_email_routing_resource" {
  command = plan

  # Static: every .tf file of envs/edge and of the module it calls.
  assert {
    condition = alltrue([
      for f in concat(
        [for name in fileset(path.module, "*.tf") : "${path.module}/${name}"],
        [for name in fileset("${path.module}/../../modules/cloudflare_edge", "*.tf") : "${path.module}/../../modules/cloudflare_edge/${name}"],
      ) : !can(regex("resource\\s+\"cloudflare_email_routing_dns\"", file(f)))
    ])
    error_message = "cloudflare_email_routing_dns disables Email Routing for the whole zone on destroy; use plain DNS records (P-0360)."
  }
}

run "on_forwards_the_staff_address_on_the_subdomain" {
  command = plan

  variables {
    staff_mail_subdomain   = "staff.example.org"
    staff_mail_destination = "owner@example.net"
  }

  assert {
    condition     = module.edge.staff_mail_address == "admin-c@staff.example.org"
    error_message = "The staff address is admin-c on the subdomain."
  }
  assert {
    condition     = module.edge.staff_mail_resources == ["staff.example.org", "admin-c@staff.example.org"]
    error_message = "Records on the subdomain only, with one rule for the staff address."
  }
  assert {
    condition = toset(module.edge.staff_mail_records) == toset([
      "MX 74 route1.mx.cloudflare.net",
      "MX 84 route2.mx.cloudflare.net",
      "MX 39 route3.mx.cloudflare.net",
      "TXT \"v=spf1 include:_spf.mx.cloudflare.net ~all\"",
    ])
    error_message = "Three Email Routing MX records and the SPF record, on the subdomain."
  }
}

run "the_zone_itself_is_refused" {
  command = plan

  variables {
    staff_mail_subdomain   = "example.org"
    staff_mail_destination = "owner@example.net"
  }

  expect_failures = [var.staff_mail_subdomain]
}

run "another_zone_is_refused" {
  command = plan

  variables {
    staff_mail_subdomain   = "staff.example.net"
    staff_mail_destination = "owner@example.net"
  }

  expect_failures = [var.staff_mail_subdomain]
}

run "a_deeper_name_is_refused" {
  command = plan

  variables {
    staff_mail_subdomain   = "a.b.example.org"
    staff_mail_destination = "owner@example.net"
  }

  expect_failures = [var.staff_mail_subdomain]
}

run "on_without_a_destination_is_an_error" {
  command = plan

  variables {
    staff_mail_subdomain = "staff.example.org"
  }

  expect_failures = [var.staff_mail_destination]
}
