# One Neon project per environment [TR §4.4]. The extensions PostGIS, citext and pgcrypto are not
# created here: migration 0001 creates them (`CREATE EXTENSION IF NOT EXISTS`) when OPS-02 runs
# `pnpm db:migrate`, and the application roles come from `pnpm db:roles`.
resource "neon_project" "this" {
  name                      = var.name
  org_id                    = var.org_id
  region_id                 = var.region_id
  pg_version                = var.pg_version
  history_retention_seconds = var.history_retention_seconds

  branch {
    name = "main"
  }

  # Holds data: a plan that would destroy it fails instead. Remove this deliberately to retire it.
  lifecycle {
    prevent_destroy = true
  }
}
