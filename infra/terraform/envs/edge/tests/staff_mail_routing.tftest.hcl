# Plan-level tests of staff mail routing (P-0342, GAP-MOD01-55) with the provider mocked: no
# account, no credentials, no state. Run from this folder: terraform init -backend=false && terraform test
# They hold that routing is off by default, that it only ever enables a subdomain of the zone (never
# the zone, so its MX records stay), and that the one rule forwards the one staff address.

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
    error_message = "Routing is enabled on the subdomain only, with one rule for the staff address."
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
