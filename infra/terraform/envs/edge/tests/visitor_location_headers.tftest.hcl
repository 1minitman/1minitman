# Plan-level tests of the visitor location headers switch (P-0340) with the provider mocked: no
# account, no credentials, no state. Run from this folder: terraform init -backend=false && terraform test

mock_provider "cloudflare" {}

variables {
  zone_name = "example.org"
}

run "off_by_default" {
  command = plan

  assert {
    condition     = length(module.edge.visitor_location_headers_id) == 0
    error_message = "Without the switch the zone's managed transforms are not touched."
  }
}

run "on_turns_on_only_the_location_headers" {
  command = plan

  variables {
    visitor_location_headers = true
  }

  assert {
    condition     = length(module.edge.visitor_location_headers_id) == 1
    error_message = "With the switch on, the managed transforms resource exists."
  }
  assert {
    condition     = module.edge.visitor_location_headers_ids == ["add_visitor_location_headers"]
    error_message = "Only the visitor location headers transform is listed."
  }
}
