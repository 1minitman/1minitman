# The five private buckets of MOD-00 §3.1 [TR §4.3], the translation snapshots bucket
# (GAP-MOD02-17, TRX-082, TRX-129) and the invoice documents bucket (P-0515, TRX-305). Base names match the R2_BUCKET_* defaults in .env.example;
# each environment adds its own prefix so no bucket is shared [TR §4.4].
locals {
  buckets = {
    quarantine = "media-quarantine"
    originals  = "media-originals"
    variants   = "media-variants"
    exports    = "exports"
    backups    = "backups"
    # A published catalogue lives here until the next publish replaces it: never a lifecycle rule
    # (GAP-MOD02-17); only R2's default abort of incomplete multipart uploads applies.
    i18n_snapshots = "i18n-snapshots"
    # Invoice PDFs (MOD-10-OPS-followup-invoice-documents-bucket, P-0515, TRX-305): kept 7 years
    # with the billing record [TR §16.1], so no expiry rule; deletion is the retention job's, never
    # a bucket rule.
    invoices = "invoice-documents"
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
    # invoices: no expiry (P-0515); the default abort of incomplete multipart uploads is written
    # out so the bucket's rules are explicit like the others'.
    invoices = [local.abort_multipart]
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

  # Provider defect (cloudflare/cloudflare 5.29.0, and 5.30.0, the latest on 11 Dec 2026): for a
  # transition a rule does not use, Cloudflare's API returns an empty transition with an empty
  # condition, which the provider keeps in state, so every plan shows
  # `- condition = {} -> null` on those transitions. The module cannot declare the empty value
  # (`condition.type` is required), so only the unused slot of each rule is ignored. The paths are
  # rule positions: rule 0 is abort-incomplete-multipart-7d (uses only the abort transition), every
  # later rule uses only the delete transition; tests/r2_lifecycle_order in envs/staging holds
  # both. Drift in a used transition, `enabled` or `conditions` still shows. What this hides: a
  # transition added by hand in an unused slot (for example a delete transition on the abort
  # rule). Changing the rules means revisiting this list (infra/README.md).
  lifecycle {
    ignore_changes = [
      rules[0].delete_objects_transition,
      rules[1].abort_multipart_uploads_transition,
      rules[2].abort_multipart_uploads_transition,
    ]
  }
}

# P-1480 (TRX-1255), needs the owner's OK: the one CORS rule of any bucket. The admin console
# uploads privacy-request evidence (rule 28, P-1479) with a `PUT` to the presigned URL the API
# signs for the quarantine bucket; a browser sends that cross-origin, so R2 must answer the
# preflight. The rule allows only that:
#   - the quarantine bucket, and no other;
#   - the origins given (staging: the console's custom host and pages.dev host; production:
#     none until launch);
#   - the method PUT, never GET, HEAD, POST or DELETE;
#   - the request headers the presigned PUT carries: `Content-Type` and `If-None-Match` (P-1053;
#     `Content-Length` is set by the browser and needs no allowing);
#   - no exposed response header: the upload is checked by the API (`…/complete`), not by reading
#     the PUT's answer.
# The URL stays the only key: a presigned PUT is still needed, and it creates one object once.
resource "cloudflare_r2_bucket_cors" "quarantine_upload" {
  # A switch, not the origins' length: staging's origins are known only after the Pages
  # projects exist.
  count = var.quarantine_upload_enabled ? 1 : 0

  account_id   = var.account_id
  bucket_name  = cloudflare_r2_bucket.this["quarantine"].name
  jurisdiction = var.jurisdiction
  rules = [
    {
      id = "console-evidence-upload"
      allowed = {
        methods = ["PUT"]
        origins = var.quarantine_upload_origins
        headers = ["content-type", "if-none-match"]
      }
      max_age_seconds = 600
    },
  ]
}
