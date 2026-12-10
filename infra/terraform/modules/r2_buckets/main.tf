# The five private buckets of MOD-00 §3.1 [TR §4.3]. Base names match the R2_BUCKET_* defaults
# in .env.example; each environment adds its own prefix so no bucket is shared [TR §4.4].
locals {
  buckets = {
    quarantine = "media-quarantine"
    originals  = "media-originals"
    variants   = "media-variants"
    exports    = "exports"
    backups    = "backups"
  }

  day = 86400

  # R2 applies a default rule (abort incomplete multipart uploads after 7 days) to a new bucket.
  # Setting lifecycle rules replaces the defaults, so the same rule is written out again.
  abort_multipart = {
    id         = "abort-incomplete-multipart-7d"
    enabled    = true
    conditions = { prefix = "" }
    abort_multipart_uploads_transition = {
      condition = { type = "Age", max_age = 7 * local.day }
    }
  }

  # Each list is in the order Cloudflare's API returns the rules (abort-multipart first, then the
  # rest by id). The provider compares the list in order, so any other order leaves a permanent
  # in-place diff in every plan although the rules are the same. tests/r2_lifecycle_order in
  # envs/staging holds the order.
  lifecycle_rules = {
    # exports: 7-day life (MOD-00 §3.1).
    exports = [
      local.abort_multipart,
      {
        id         = "expire-7d"
        enabled    = true
        conditions = { prefix = "" }
        delete_objects_transition = {
          condition = { type = "Age", max_age = 7 * local.day }
        }
      },
    ]
    # backups: daily/ 30 days, monthly/ 12 months (365 days); key layout from
    # apps/worker/src/jobs/backups-dump.ts, GAP-MOD00-40 (c).
    backups = [
      local.abort_multipart,
      {
        id         = "expire-daily-30d"
        enabled    = true
        conditions = { prefix = "daily/" }
        delete_objects_transition = {
          condition = { type = "Age", max_age = 30 * local.day }
        }
      },
      {
        id         = "expire-monthly-12m"
        enabled    = true
        conditions = { prefix = "monthly/" }
        delete_objects_transition = {
          condition = { type = "Age", max_age = 365 * local.day }
        }
      },
    ]
  }
}

resource "cloudflare_r2_bucket" "this" {
  for_each = local.buckets

  account_id   = var.account_id
  name         = "${var.name_prefix}${each.value}"
  jurisdiction = var.jurisdiction

  # Holds data: a plan that would destroy it fails instead. Remove this deliberately to retire it.
  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_r2_bucket_lifecycle" "this" {
  for_each = local.lifecycle_rules

  account_id   = var.account_id
  bucket_name  = cloudflare_r2_bucket.this[each.key].name
  jurisdiction = var.jurisdiction
  rules        = each.value
}
