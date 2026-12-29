# 1MM-OPS-RUNBOOKS · Operations runbooks

|              |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Document** | 1MM-OPS-RUNBOOKS                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Status**   | Draft · v0.1 · 26 Dec 2026 (P-1098, TRX-872)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Audience** | The on-call admin, super admins, the owner, engineers and coding agents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Owner**    | Engineering lead (code owners)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Sources**  | `apps/worker/src/platform/failure-notifier.ts`, `apps/worker/src/platform/attempt.ts`, `apps/worker/src/platform/super-admins.ts`, `apps/worker/src/platform/escalate-staleness.ts`, `apps/worker/src/jobs/*.ts`, `apps/worker/src/billing/*.ts`, `apps/worker/src/notifications/trusted-contacts.ts`, `apps/worker/src/cli/*.ts`, `apps/api/src/modules/*/infrastructure/*.ts`, `apps/api/src/cli/break-glass.ts`, `apps/admin/src/routes/*.tsx`, `apps/admin/src/lib/jobs.ts`, `packages/db/src/otp-sms.ts`, `packages/db/src/break-glass.ts`, `packages/db/migrations/0001_baseline_v3_4.sql`, `0178_age_check_member.sql`, `0212_privacy_request_register.sql`, `0328_slo_and_ops_alerts.sql`, `packages/contracts/src/routes/platform-admin.ts`, `packages/contracts/src/schemas/admin.ts`, `infra/README.md`, `.env.example`, [1MM-DB-05](../database/1MM-DB-05-SECURITY.md) §13, [1MM-DB-06](../database/1MM-DB-06-DATA-PROTECTION.md) §10, [1MM-LOG-03](../1MM-LOG-03-TECHNICAL-REFERENCE-EXTENSIONS.md) TRX-153, TRX-158, [TR §10.3], [TR §11], [TR §13.4], [TR §14], [ADM A04], [WEB §8] |
| **Related**  | [1MM-EXE-MOD-17](../execution/1MM-EXE-MOD-17-NETWORK-AND-SECURITY-OPERATIONS.md), [1MM-EXE-MOD-19](../execution/1MM-EXE-MOD-19-HARDENING-AND-LAUNCH.md), [1MM-STD-11](../standards/1MM-STD-11-SECURITY-AND-COMPLIANCE.md), [1MM-STD-16](../standards/1MM-STD-16-DEFENSIVE-PROGRAMMING.md), [1MM-LOG-04](../1MM-LOG-04-OPEN-DECISIONS-AND-FOLLOW-UPS.md) DEC-045, [infra/README](../../infra/README.md), [USAGE](../USAGE.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

**What this document is for and when to open it.** It says what the on-call admin does when the
console raises an alert, and how the standing procedures run: re-running a failed job, a restore
and its quarterly drill, the SMS failover for one-time codes, and the owner's vendor spend
alarms. Open it when a bell or banner names an alert, before you re-run a job, and before a
restore. It covers only what is built on `develop` on 26 Dec 2026. Each later alert adds its own
section in the same shape (section 10).

Every fact cites the file it comes from. Where the sources say nothing, the text says **owner to
confirm**. Where a screen or tool is planned but not built, it says **not built yet** and names
the task. Roles only: "the on-call admin", "a super admin", "the owner". Names, numbers and
accounts stay outside this public repository ([1MM-LOG-04](../1MM-LOG-04-OPEN-DECISIONS-AND-FOLLOW-UPS.md)
DEC-045).

## 1. How an alert reaches a person

1. **The bell.** Every alert is one `admin_notifications` row per recipient: a type, a priority,
   a title, an optional link and a dedupe key, so a repeat writes nothing
   (`packages/db/src/schema/admin.ts`). The admin sees it in the console bell and on
   `/notifications` (`apps/admin/src/routes/notifications.tsx`). Opening a notice marks it read
   and follows its link (`apps/admin/src/shell/notice-list.tsx`).
2. **Priority.** 1 is high, 2 normal, 3 low; 2 is the column default
   (`packages/contracts/src/schemas/admin-console.ts`, `packages/db/src/schema/admin.ts`). The
   newest unread priority 1 notice also shows as a banner across the console. "Dismiss" hides it
   in that tab only and leaves it unread (`apps/admin/src/shell/urgent-banner.tsx`).
3. **The live stream.** Some alerts also send an event to the open console tabs
   (`security.alert`, `report.urgent`, the approval events). The bell row is the record; the event
   is best effort.
4. **Retention.** Bell rows are kept 90 days and hold ids only, no personal data
   (`packages/db/migrations/0001_baseline_v3_4.sql`, table comment).
5. **Who is "on call".** Each alert goes to the holders of one permission, or to the super admins.
   The rota, the incident owner and the deputies are the owner's to name (DEC-045, deferred to
   the MOD-19 launch gate).
6. **E-mail and chat (P-1087).** Every priority-1 notice, and `job.failed`,
   `safety.escalation_unacknowledged` and `safety.checkin_not_escalated` whatever their priority,
   is also sent once per event to the on-call e-mail alias (`ALERTS_EMAIL_TO`) and a team chat
   webhook (`ALERTS_CHAT_WEBHOOK_URL`) by the worker within about a minute
   (`apps/worker/src/alerts/deliver.ts`). A message carries the type, priority, time, how many
   admins it reached and the console link, never the notice's title or body. A channel left unset
   is off, and the worker warns once at start outside local. The alias and the webhook are the
   owner's to set.
7. **The worker itself.** The worker keeps a heartbeat; `GET /health/worker` answers 503 when it is
   missing or stale, for the uptime monitor (the owner's to set up). `/ready` shows the heartbeat
   for information only (`apps/worker/src/platform/heartbeat.ts`).
8. **Other channels.** A failed job is also logged and sent to Sentry
   (`apps/worker/src/platform/attempt.ts`). A sign-in alert also e-mails the admin it names
   (`apps/api/src/modules/admin-access/infrastructure/alerts-repository.ts`). Paging by phone:
   owner to confirm.

## 2. Alert index

### 2.1 Alerts

Each row has its own section in section 3.

| Type                               | Priority | Who gets it                                                            | Raised by                                                                           | Section |
| ---------------------------------- | -------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------- |
| `job.failed`                       | 2        | Holders of `jobs.read`                                                 | Any worker job (`apps/worker/src/platform/attempt.ts`); `webhooks.retry`            | 3.1     |
| `chain.broken`                     | 1        | Holders of `audit.read`                                                | `audit.verify_chain` (`apps/worker/src/jobs/audit-verify-chain.ts`)                 | 3.2     |
| `vendor.failover`                  | 1        | Super admins                                                           | `vendor.health` (`apps/worker/src/jobs/vendor-health.ts`)                           | 3.3     |
| `translation.snapshot_invalid`     | 1        | Super admins                                                           | `i18n.publish` (`apps/worker/src/jobs/i18n-publish.ts`)                             | 3.4     |
| `security.alert` (sign-in)         | 1        | The admin concerned and global holders of `admins.manage`              | Admin sign-in (`apps/api/.../admin-access/infrastructure/alerts-repository.ts`)     | 3.5     |
| `security.alert` (detection)       | 1        | Holders of `network.respond`                                           | `security.detect` (`apps/worker/src/jobs/security-detect.ts`)                       | 3.6     |
| `breakglass.activated`             | 1        | Super admins                                                           | Break-glass open (`packages/db/src/break-glass.ts`)                                 | 3.7     |
| `breakglass.closed`                | 1        | Super admins                                                           | Break-glass close or expiry (`packages/db/src/break-glass.ts`)                      | 3.8     |
| `config.flag.kill`                 | 1        | Super admins                                                           | Kill switch (`apps/api/.../platform-config/.../config-admin-repository.ts`)         | 3.9     |
| Config change (type = action)      | 1        | Super admins                                                           | An approved config change (`apps/api/.../platform-config/.../config-news.ts`)       | 3.10    |
| `report.urgent`                    | 1        | Holders of `cases.read` whose scope covers the case                    | `reports.urgent_notify` (`apps/worker/src/jobs/reports-urgent-notify.ts`)           | 3.11    |
| `safety.escalation_created`        | 1        | Holders of `safety.escalations`                                        | `checkin.escalate`; `POST /v1/safety/help`                                          | 3.12    |
| `safety.contact_unreached`         | 1        | Holders of `safety.escalations`                                        | Trusted-contact sender (`apps/worker/src/notifications/trusted-contacts.ts`)        | 3.13    |
| `safety.escalation_unacknowledged` | 1        | Holders of `safety.escalations`                                        | `safety.escalations_unacked` (`apps/worker/src/jobs/safety-escalations-unacked.ts`) | 3.20    |
| `safety.checkin_not_escalated`     | 1        | Holders of `safety.escalations`                                        | `checkin.escalate` (`apps/worker/src/jobs/checkin-jobs.ts`)                         | 3.21    |
| `vendor.down`                      | 1        | Super admins                                                           | `vendor.health` (`apps/worker/src/jobs/vendor-health.ts`)                           | 3.22    |
| `vendor.recovered`                 | 2        | Super admins                                                           | `vendor.health` (`apps/worker/src/jobs/vendor-health.ts`)                           | 3.23    |
| `slo.burn` (fast)                  | 1        | Super admins                                                           | `slo.evaluate` (`apps/worker/src/jobs/slo-evaluate.ts`)                             | 3.24    |
| `slo.burn` (slow)                  | 2        | Super admins                                                           | `slo.evaluate` (`apps/worker/src/jobs/slo-evaluate.ts`)                             | 3.24    |
| `api.error_spike`                  | 1        | Super admins                                                           | `slo.evaluate` (`apps/worker/src/jobs/slo-evaluate.ts`)                             | 3.25    |
| `security.mfa_gap`                 | 1        | Super admins                                                           | `ops.checks` (`apps/worker/src/jobs/ops-checks.ts`)                                 | 3.26    |
| `db.default_partition`             | 1        | Super admins                                                           | `ops.checks` (`apps/worker/src/jobs/ops-checks.ts`)                                 | 3.27    |
| `safety.checkin_escalate_stale`    | 1        | Holders of `safety.escalations` and super admins                       | Worker poll (`apps/worker/src/platform/escalate-staleness.ts`)                      | 3.28    |
| `api.latency`                      | 1        | Super admins                                                           | `slo.evaluate` (`apps/worker/src/jobs/slo-evaluate.ts`)                             | 3.29    |
| `badge.sla_at_risk`                | 1        | Holders of `badges.review`                                             | `ops.checks` (`apps/worker/src/jobs/ops-checks.ts`)                                 | 3.30    |
| `notifications.failure_rate`       | 1        | Super admins                                                           | `ops.checks` (`apps/worker/src/jobs/ops-checks.ts`)                                 | 3.31    |
| `webhooks.signature_spike`         | 1        | Super admins                                                           | `ops.checks` (`apps/worker/src/jobs/ops-checks.ts`)                                 | 3.32    |
| `billing.dispute_due`              | 1        | Holders of `billing.disputes`                                          | `billing.disputes_sync` (`apps/worker/src/billing/disputes-sync.ts`)                | 3.14    |
| `billing.chargeback_unmatched`     | 1        | Holders of `billing.disputes`                                          | `billing.disputes_sync` (`apps/worker/src/billing/disputes-sync.ts`)                | 3.15    |
| `billing.role_drift`               | 1        | Holders of `billing.read`                                              | `entitlements.reconcile` (`apps/worker/src/billing/entitlements-reconcile.ts`)      | 3.16    |
| `privacy.request_created`          | 2        | Holders of `privacy.requests`                                          | A new request from the app or web form (migration 0212)                             | 3.17    |
| `privacy.legal_hold_review_due`    | 2        | The requester and holders of `privacy.legal_holds`                     | `holds.review` (`apps/worker/src/jobs/holds-review.ts`)                             | 3.18    |
| `cms.media_expired`                | 2        | The item's last editor; with none active, holders of `content.publish` | `media.expiry` (`apps/worker/src/platform/failure-notifier.ts`)                     | 3.19    |

"Super admins" means every active admin with a live global `super_admin` grant, never a
break-glass account or grant (`superAdminRecipientsSql`, `packages/db/src/break-glass.ts`).
"Holders of" a permission means active admins who hold it through a role that is not archived,
revoked or expired (for example `apps/worker/src/platform/failure-notifier.ts`).

### 2.2 Work notices

These are part of normal work, not alerts. They need no runbook: the link opens the item.

| Type                       | Priority | Who gets it                                             | Raised by                                                                                |
| -------------------------- | -------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `approval.requested`       | 2        | Holders of `approvals.decide`                           | `apps/api/src/modules/admin-access/infrastructure/approval-announcer.ts`                 |
| `approval.decided`         | 2        | The requester and the decider; on expiry, the requester | `approval-announcer.ts`; `approvals.expire` (`apps/worker/src/jobs/approvals-expire.ts`) |
| `case.assigned`            | 2        | The admin a case is assigned to                         | `apps/api/src/modules/safety-cases/infrastructure/case-store.ts`                         |
| `case.watched_decided`     | 2        | A case's watchers, except the decider                   | `apps/api/src/modules/safety-cases/infrastructure/case-extras-store.ts`                  |
| `case.age_check_submitted` | 2        | The admin who asked for the age check                   | `submit_age_check()` (`packages/db/migrations/0178_age_check_member.sql`)                |
| `export.ready`             | 2        | The admin who asked for the export                      | `exports.admin.build` (`apps/worker/src/jobs/exports-admin-build.ts`)                    |

The table comment on `admin_notifications` also names `case.sla_breach`, `escalation.created`,
`support.assigned` and `config.changed` as bell types. No code on `develop` writes those as bell
types: escalations use `safety.escalation_created`, and config changes use the approval's action
(section 3.10). `escalation.created` and `config.changed` are live stream events instead.

## 3. Alerts

Every section has the same rows: priority, who gets it, what raised it, what it means, first
checks, resolve or escalate, and how to confirm it is over.

### 3.1 `job.failed`

| Row                 | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 2 (no banner). No link: the title is the job name (`apps/worker/src/platform/failure-notifier.ts`).                                                                                                                                                                                                                                                                                                                                                                              |
| Who gets it         | Holders of `jobs.read`. The source does not state the recipient rule; GAP-MOD00-31 asks the owner to confirm it (`failure-notifier.ts`).                                                                                                                                                                                                                                                                                                                                         |
| What raised it      | The worker, once per failed job: the last retry failed (`retries_exhausted`), the payload did not match the job's schema (`invalid_payload`), or a run completed but what it ran failed (`run_failed`, `site.publish` and `cms-media-process`) (`apps/worker/src/platform/attempt.ts`, `failure-notifier.ts`). Also `webhooks.retry` for a webhook event that reached its retry cap or was refused for good (`permanent_refusal`) (`apps/worker/src/billing/webhooks-retry.ts`). |
| What it means       | A job stopped without finishing its work. The queue will not retry it again by itself.                                                                                                                                                                                                                                                                                                                                                                                           |
| First checks        | The Jobs page, A31 `/platform/jobs` (section 4). When the title is `webhooks.retry`, the failed event is on A19 `/revenue/webhooks` (`apps/admin/src/routes/revenue.webhooks.index.tsx`).                                                                                                                                                                                                                                                                                        |
| Resolve or escalate | Follow section 4. A webhook event is replayed from its own page, A19 `/revenue/webhooks/:id`, with `billing.webhooks_replay` and a reason (`revenue.webhooks.$webhookId.tsx`). A permanent refusal never passes on replay without a fix: escalate it to an engineer.                                                                                                                                                                                                             |
| Confirm it is over  | The job's status on A31 is no longer "failing" and its next run completed; for a webhook event, its status on A19 is no longer `failed`.                                                                                                                                                                                                                                                                                                                                         |

### 3.2 `chain.broken`

| Row                 | What to do                                                                                                                                                                                                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). Link `/access/audit/chain`, A07 (`apps/worker/src/jobs/audit-verify-chain.ts`; P-1105).                                                                                                                                                                                                        |
| Who gets it         | Holders of `audit.read` (`audit-verify-chain.ts`; coordinator, 8 Dec 2026, TRX-119).                                                                                                                                                                                                                       |
| What raised it      | `audit.verify_chain`, the nightly walk of the hash-chained audit log, or a range check an admin asked for. Once per break (`audit-verify-chain.ts`).                                                                                                                                                       |
| What it means       | An audit row fails its link or hash (`chain_mismatch`), or rows were written with no place in the chain (`null_chain_seq`). The job opens or links a security incident, severity 1, category `admin_access_abuse` (`audit-verify-chain.ts`). Treat it as possible tampering [TR §14].                      |
| First checks        | A07 `/access/audit/chain`: the latest run, its period and rows, the first bad row and its incident (`apps/admin/src/routes/access.audit.chain.tsx`). The audit log is on A07 `/access/audit`.                                                                                                              |
| Resolve or escalate | Escalate at once to a super admin and the owner as a security incident. Do not change audit rows. The incident screens are not built yet (MOD-17-ADM-03); the incident playbooks are not written yet (section 8). "Verify range now" on A07 checks up to 7 days again (`POST /audit/chain-runs`, TRX-181). |
| Confirm it is over  | Owner to confirm. A later run on A07 shows `ok`, and the incident is closed by its owner.                                                                                                                                                                                                                  |

### 3.3 `vendor.failover`

| Row                 | What to do                                                                                                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). Title `<from> → <to>` in vendor codes; link `/platform/vendors` (`apps/worker/src/jobs/vendor-health.ts`).                                                                                     |
| Who gets it         | Super admins (`apps/worker/src/platform/super-admins.ts`).                                                                                                                                                 |
| What raised it      | `vendor.health`, every minute, when the SMS failover for one-time codes turns on or off. Once per change (`vendor-health.ts`, TRX-153).                                                                    |
| What it means       | On: the primary SMS vendor failed enough probes in a row, and codes now go through the fallback. Off: the primary passed enough probes in a row and sends again (`packages/db/src/otp-sms.ts`).            |
| First checks        | A31 `/platform/vendors`: each vendor's card, its health and its 24-hour rate (`apps/admin/src/routes/platform.vendors.tsx`; GAP-MOD02-76). Then section 6.                                                 |
| Resolve or escalate | Section 6. Check the vendor's own status page and account (balance, sender ID): owner to confirm the steps. Escalate to the owner, who holds the vendor accounts (`infra/README.md`, "Messaging vendors"). |
| Confirm it is over  | A second `vendor.failover` notice titled back to the primary (failover off), and the primary's card is healthy on A31.                                                                                     |

### 3.4 `translation.snapshot_invalid`

| Row                 | What to do                                                                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Priority            | 1 (banner). Title `<locale> v<version> missing` or `mismatch`; link `/comms/translations` (`apps/worker/src/jobs/i18n-publish.ts`).                                                                          |
| Who gets it         | Super admins (`i18n-publish.ts`).                                                                                                                                                                            |
| What raised it      | `i18n.publish`, every 15 minutes: for each locale's newest publish, it reads the snapshot and compares its SHA-256 with the one recorded. Once per locale, version and outcome (`i18n-publish.ts`, TRX-153). |
| What it means       | The published translations file for a locale is gone (`missing`) or is not the file that was published (`mismatch`).                                                                                         |
| First checks        | A25 `/comms/translations` (`apps/admin/src/routes/comms.translations.index.tsx`). Hosted environments keep snapshots in the bucket named by `R2_BUCKET_I18N_SNAPSHOTS` (`i18n-publish.ts`).                  |
| Resolve or escalate | A `mismatch` means the file changed after publishing: escalate to a super admin and the owner. Whether to publish again or restore the object: owner to confirm.                                             |
| Confirm it is over  | The worker logs each check ("i18n snapshots checked", with the bad ones listed) (`i18n-publish.ts`). The next run lists none, and no new notice comes for the locale.                                        |

### 3.5 `security.alert` (admin sign-in)

| Row                 | What to do                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). The title is the rule. The admin concerned is linked to `/account/security`; others to `/access/sessions` (`apps/api/src/modules/admin-access/infrastructure/alerts-repository.ts`).                                                                                                                                                                                                                           |
| Who gets it         | The admin the alert is about (not for `spray`) and every global holder of `admins.manage` (`alerts-repository.ts`).                                                                                                                                                                                                                                                                                                        |
| What raised it      | The admin sign-in path. Rules: `new_network`, `new_country`, `impossible_travel`, `repeated_failures`, `spray`, `offhours_super_admin`, `passkey_anomaly`, `new_trusted_device` (`apps/api/src/modules/admin-access/application/security-alerts.ts`).                                                                                                                                                                      |
| What it means       | A sign-in to the console looked unusual by that rule. It may be the admin themselves.                                                                                                                                                                                                                                                                                                                                      |
| First checks        | A03 `/access/sessions` (everyone's sessions with `admins.manage`) and the admin's A08 page `/access/admins/:id` (`apps/admin/src/routes/access.sessions.tsx`, `access.admins.$adminId.tsx`). Ask the admin, by a channel you already know is theirs, whether it was them.                                                                                                                                                  |
| Resolve or escalate | Answer the alert `expected` or `not_me` with `POST /admin/v1/security-alerts/{alert_id}/respond`. `not_me` locks the account, ends its sessions and opens an incident, without approval ([MOD-01](../execution/1MM-EXE-MOD-01-ADMIN-ACCESS-AND-GOVERNANCE.md) §4.1). A console control to answer it is not built yet on `develop` (owner to confirm the task). Sessions can be ended on A03 with `admins.sessions.revoke`. |
| Confirm it is over  | The alert's status is no longer `open` (`GET /admin/v1/security-alerts`).                                                                                                                                                                                                                                                                                                                                                  |

### 3.6 `security.alert` (network detection)

| Row                 | What to do                                                                                                                                                                                                        |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). The title is the rule; link `/network/detections` (`apps/worker/src/jobs/security-detect.ts`).                                                                                                        |
| Who gets it         | Holders of `network.respond` (`apps/worker/src/realtime/admin-events.ts`).                                                                                                                                        |
| What raised it      | `security.detect`, every minute: each configured rule whose threshold a network prefix passed in a window. One per rule, subject and window. A rule with no threshold set is off (`security-detect.ts`, TRX-620). |
| What it means       | Traffic from one network prefix went over a detection rule's threshold.                                                                                                                                           |
| First checks        | A32 Detections is not built yet (MOD-17-ADM-02). Until then: `GET /admin/v1/network/detections` (`packages/contracts/src/routes`).                                                                                |
| Resolve or escalate | Owner to confirm. Responses (IP lists, WAF) are A32 screens, not built yet (MOD-17-ADM-02). Escalate to a super admin.                                                                                            |
| Confirm it is over  | Owner to confirm. No new detection for the same rule and prefix in the next windows.                                                                                                                              |

### 3.7 `breakglass.activated`

| Row                 | What to do                                                                                                                                                                                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). Link `/access/admins/:id`, the break-glass account (`packages/db/src/break-glass.ts`).                                                                                                                                                             |
| Who gets it         | Super admins (`break-glass.ts`).                                                                                                                                                                                                                               |
| What raised it      | The break-glass account was opened with a 4-hour global `super_admin` grant: by an approved `POST /admin/v1/break-glass/activate`, or by two custodians with the offline CLI `apps/api/src/cli/break-glass.ts activate`, which the owner runs, never an agent. |
| What it means       | Emergency full access is live for up to 4 hours.                                                                                                                                                                                                               |
| First checks        | The account's A08 page `/access/admins/:id` (roles, sessions, audit) and A07 `/access/audit` for its actions.                                                                                                                                                  |
| Resolve or escalate | If nobody expected it, escalate to the owner at once. Close it early with `POST /admin/v1/break-glass/close` or the CLI's `close`.                                                                                                                             |
| Confirm it is over  | A `breakglass.closed` notice (section 3.8).                                                                                                                                                                                                                    |

### 3.8 `breakglass.closed`

| Row                 | What to do                                                                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). Link `/access/admins/:id` (`packages/db/src/break-glass.ts`).                                                                                                    |
| Who gets it         | Super admins (`break-glass.ts`).                                                                                                                                             |
| What raised it      | A close: `POST /admin/v1/break-glass/close`, the CLI's `close`, or `admin.break_glass.expire` when the 4 hours run out (`apps/worker/src/jobs/admin-break-glass-expire.ts`). |
| What it means       | The account is suspended and locked, its sessions ended, and a security incident opened, "Break-glass access closed: review its actions", severity 2 (`break-glass.ts`).     |
| First checks        | A07 `/access/audit` for what the account did while open.                                                                                                                     |
| Resolve or escalate | Review its actions and close the incident. The incident screens are not built yet (MOD-17-ADM-03). Who reviews: owner to confirm (DEC-045).                                  |
| Confirm it is over  | The incident is closed by its owner.                                                                                                                                         |

### 3.9 `config.flag.kill`

| Row                 | What to do                                                                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). Link `/platform/flags/:key`; the body is the admin's reason (`apps/api/src/modules/platform-config/infrastructure/config-admin-repository.ts`).                  |
| Who gets it         | Super admins (`apps/api/src/modules/platform-config/infrastructure/admin-sql.ts`).                                                                                           |
| What raised it      | An admin turned off an enabled kill switch at once, without an approval (`config-admin-repository.ts`).                                                                      |
| What it means       | A feature is off for everyone, now.                                                                                                                                          |
| First checks        | A31 `/platform/flags/:key`: the flag, its state and its history (`apps/admin/src/routes/platform.flags.$key.tsx`). Read the reason.                                          |
| Resolve or escalate | If it was not expected, ask the admin who did it (A07 audit, action `config.flag.kill`). Turning it back on is a change a second admin approves (`platform.flags.$key.tsx`). |
| Confirm it is over  | The flag shows the intended state on A31.                                                                                                                                    |

### 3.10 Config change notices

| Row                 | What to do                                                                                                                                                                                                                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). The type is the approval's action; the title is "Config change approved: {target}"; the link opens the flag's page for a flag, and the list page for a remote-config key, a rate limit, a vendor, a country or a city (`apps/api/src/modules/platform-config/infrastructure/config-news.ts`; `ADMIN_NOTICE_LINKS`, P-1105). |
| Who gets it         | Super admins (`admin-sql.ts`).                                                                                                                                                                                                                                                                                                          |
| What raised it      | An approved change to a flag, remote-config key, rate limit, vendor (settings or secret rotation), country or city (`platform-executors.ts`, `config-executors.ts`).                                                                                                                                                                    |
| What it means       | A platform setting changed after a second admin approved it.                                                                                                                                                                                                                                                                            |
| First checks        | The linked page under `/platform/` and the approval on A06 `/access/approvals`.                                                                                                                                                                                                                                                         |
| Resolve or escalate | None if expected. If not, escalate to a super admin; a reversal is a new change with its own approval.                                                                                                                                                                                                                                  |
| Confirm it is over  | The setting shows the intended value.                                                                                                                                                                                                                                                                                                   |

### 3.11 `report.urgent`

| Row                 | What to do                                                                                                                                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). Title "Urgent report {ref}"; link `/safety/cases/:id`, or `/safety/reports` when the report has no case (`apps/worker/src/jobs/reports-urgent-notify.ts`).                                                                                  |
| Who gets it         | Holders of `cases.read` whose scope covers the report's case (global, the case's country, the queue while unclaimed or claimed by them, their own claim). When nobody covers it, the job logs it and tries again next run (`reports-urgent-notify.ts`). |
| What raised it      | `reports.urgent_notify`, every minute, for an open report whose reason must reach a person within the hour (`report_reasons.human_within_1h`) (`reports-urgent-notify.ts`).                                                                             |
| What it means       | A member reported harassment or a minor, or another reason marked urgent. A person must look within the hour.                                                                                                                                           |
| First checks        | A14 `/safety/cases/:id` or `/safety/reports` (`apps/admin/src/routes/safety.cases.$caseId.tsx`, `safety.reports.index.tsx`).                                                                                                                            |
| Resolve or escalate | Claim the case and decide it on A14. Escalation for danger to life: owner to confirm (the incident playbooks, section 8).                                                                                                                               |
| Confirm it is over  | The report is no longer open, triaged or in review.                                                                                                                                                                                                     |

### 3.12 `safety.escalation_created`

| Row                 | What to do                                                                                                                                                                                                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). Title: the kind and its SE reference ("Missed check-in", "Needs help", "Emergency call", "Urgent report", "Money scam pattern"); link `/safety/escalations/:id` (`apps/api/src/modules/meetups/infrastructure/escalations-store.ts`, `apps/worker/src/jobs/checkin-jobs.ts`). |
| Who gets it         | Holders of `safety.escalations`. One notice per escalation, whichever path raised it.                                                                                                                                                                                                     |
| What raised it      | `checkin.escalate`, every minute, for a check-in past its answer time; or a member's `POST /v1/safety/help` (`apps/api/src/modules/meetups/application/meetups.ts`).                                                                                                                      |
| What it means       | A member may be in danger at a meet-up.                                                                                                                                                                                                                                                   |
| First checks        | The safety desk, A15, is not built yet (MOD-13-ADM-01, MOD-13-ADM-02); the link opens no console page on `develop`. Until then: `GET /admin/v1/escalations` (`packages/contracts/src/routes`).                                                                                            |
| Resolve or escalate | Owner to confirm, until A15 and the desk procedure exist. Trusted contacts get their own message from the system (`checkin-jobs.ts`).                                                                                                                                                     |
| Confirm it is over  | Owner to confirm (the escalation's status on A15).                                                                                                                                                                                                                                        |

### 3.13 `safety.contact_unreached`

| Row                 | What to do                                                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). Title "Trusted contact not reached (…last 4 digits)"; link `/safety/escalations` (`apps/worker/src/notifications/trusted-contacts.ts`).        |
| Who gets it         | Holders of `safety.escalations` (`trusted-contacts.ts`).                                                                                                   |
| What raised it      | The trusted-contact sender, when a missed check-in message to a contact failed for good: retries used up, or the number opted out (`trusted-contacts.ts`). |
| What it means       | Nobody outside the desk was told about the missed check-in by that contact.                                                                                |
| First checks        | As section 3.12: A15 is not built yet (MOD-13-ADM-01).                                                                                                     |
| Resolve or escalate | Owner to confirm.                                                                                                                                          |
| Confirm it is over  | Owner to confirm.                                                                                                                                          |

### 3.14 `billing.dispute_due`

| Row                 | What to do                                                                                                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). The title is the dispute id; link `/revenue/disputes/:id` (`apps/worker/src/billing/disputes-sync.ts`).                                                                       |
| Who gets it         | Holders of `billing.disputes` (`disputes-sync.ts`).                                                                                                                                       |
| What raised it      | `billing.disputes_sync`, hourly: a dispute that needs a response, with no evidence sent, within `billing.dispute_due_alert_hours` of its due date. Once per dispute (`disputes-sync.ts`). |
| What it means       | A missed deadline loses the dispute by default (`disputes-sync.ts`).                                                                                                                      |
| First checks        | A20 `/revenue/disputes/:id` (`apps/admin/src/routes/revenue.disputes.$disputeId.tsx`).                                                                                                    |
| Resolve or escalate | Answer the dispute on A20 before the due date (`billing.disputes`).                                                                                                                       |
| Confirm it is over  | The dispute has evidence sent or is no longer `needs_response`.                                                                                                                           |

### 3.15 `billing.chargeback_unmatched`

| Row                 | What to do                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). The title is the provider's chargeback id; link `/revenue/disputes` (`apps/worker/src/billing/disputes-sync.ts`).         |
| Who gets it         | Holders of `billing.disputes` (`disputes-sync.ts`).                                                                                   |
| What raised it      | `billing.disputes_sync`: a Flutterwave chargeback on a payment the platform has no row for. It is not copied in (`disputes-sync.ts`). |
| What it means       | A chargeback exists that the console cannot show as a dispute.                                                                        |
| First checks        | A20 `/revenue/disputes`; the payment in the Flutterwave dashboard (owner's account).                                                  |
| Resolve or escalate | Escalate to the owner and an engineer: the payment is missing from the ledger. Owner to confirm the steps.                            |
| Confirm it is over  | Owner to confirm.                                                                                                                     |

### 3.16 `billing.role_drift`

| Row                 | What to do                                                                                                                                                                                                                             |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner; also sent by e-mail and chat, section 1), since P-1089: `v_role_drift` must be empty. Title `entitlements.reconcile: N repaired`; link `/revenue/drift`, A19 (`apps/worker/src/billing/entitlements-reconcile.ts`; P-1105). |
| Who gets it         | Holders of `billing.read` (`entitlements-reconcile.ts`).                                                                                                                                                                               |
| What raised it      | `entitlements.reconcile`, hourly, once per run that found drift (`entitlements-reconcile.ts`).                                                                                                                                         |
| What it means       | Some members' cached role or plan differed from what their grants compute (`v_role_drift`). The job already repaired them and asked the provider to re-sync those with a subscription.                                                 |
| First checks        | A19 `/revenue/drift` (`apps/admin/src/routes/revenue.drift.tsx`). The list is normally empty.                                                                                                                                          |
| Resolve or escalate | A member still listed: "Re-sync from provider" on A19 (`billing.webhooks_replay`, a reason). Drift on every run: escalate to an engineer.                                                                                              |
| Confirm it is over  | A19 `/revenue/drift` is empty, and the next hourly run raises no notice.                                                                                                                                                               |

### 3.17 `privacy.request_created`

| Row                 | What to do                                                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 2. Title "Privacy request {ref}"; link `/privacy/requests/:id` (`packages/db/migrations/0212_privacy_request_register.sql`). |
| Who gets it         | Holders of `privacy.requests` (migration 0212).                                                                              |
| What raised it      | A new privacy request from the app or the web form (migration 0212).                                                         |
| What it means       | A member asked to use a data right. The request has a due date.                                                              |
| First checks        | A36 is not built yet (MOD-16-ADM-02). Until then: `GET /admin/v1/privacy/requests`.                                          |
| Resolve or escalate | Through A36 once built; the DPO handles it. Owner to confirm until then.                                                     |
| Confirm it is over  | The request is closed in the register.                                                                                       |

### 3.18 `privacy.legal_hold_review_due`

| Row                 | What to do                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 2. Title "Legal hold {ref} is due for review"; link `/privacy/legal-holds/:id` (`apps/worker/src/jobs/holds-review.ts`).    |
| Who gets it         | The admin who asked for the hold, while active, and holders of `privacy.legal_holds` (`holds-review.ts`).                   |
| What raised it      | `holds.review`, daily: a hold still pending or live whose review date has passed. Once per review date (`holds-review.ts`). |
| What it means       | Someone must decide whether the hold still needs to stand.                                                                  |
| First checks        | A36 is not built yet (MOD-16-ADM-02). Until then: `GET /admin/v1/privacy/legal-holds`.                                      |
| Resolve or escalate | Owner to confirm; the decision is legal, not technical.                                                                     |
| Confirm it is over  | The hold has a new review date or is released.                                                                              |

### 3.19 `cms.media_expired`

| Row                 | What to do                                                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 2. No link; the body names the media and the item by id (`apps/worker/src/platform/failure-notifier.ts`).                        |
| Who gets it         | The item's last editor while active; otherwise holders of `content.publish` (`failure-notifier.ts`).                             |
| What raised it      | `media.expiry`: a library file's licence or consent expired while live content used it (`apps/worker/src/jobs/media-expiry.ts`). |
| What it means       | The item was unpublished, or its hero or social image is hidden until replaced.                                                  |
| First checks        | The CMS screens are not built yet (MOD-15 admin tasks).                                                                          |
| Resolve or escalate | Replace the file and publish the item again. Owner to confirm until the CMS screens exist.                                       |
| Confirm it is over  | The item is live again with a file whose licence is current.                                                                     |

### 3.20 `safety.escalation_unacknowledged`

| Row                 | What to do                                                                                                                                                                                                           |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). Title: "Unacknowledged escalation" and its SE reference only, never a name, phone or place; link `/safety/escalations/:id` (`apps/worker/src/jobs/safety-escalations-unacked.ts`).                       |
| Who gets it         | Every active holder of `safety.escalations`. One notice per escalation; a later run adds none.                                                                                                                       |
| What raised it      | `safety.escalations_unacked`, every minute: an escalation still open and not acknowledged `safety.ack_alert_minutes` (5) after it was raised (migration 0320; [TR §14]; MOD-13-OPS-01).                              |
| What it means       | A member may be in danger and nobody on the safety desk has taken the escalation (section 3.12).                                                                                                                     |
| First checks        | The safety desk, A15, is not built yet (MOD-13-ADM-01, MOD-13-ADM-02); the link opens no console page on `develop`. Until then: `GET /admin/v1/escalations/{id}` (`packages/contracts/src/routes/admin-meetups.ts`). |
| Resolve or escalate | Acknowledge it: `POST /admin/v1/escalations/{id}/acknowledge` (`admin-meetups.ts`), then follow section 3.12. Who answers when no desk holder is on shift: owner to confirm (the on-call rota, DEC-045).             |
| Confirm it is over  | The escalation is acknowledged, resolved or closed as a false alarm; no further notice comes for it.                                                                                                                 |

### 3.21 `safety.checkin_not_escalated`

| Row                 | What to do                                                                                                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner). Title: the meet-up's id only (a meet-up has no public reference; never a name, phone or place); link `/safety/escalations` (`apps/worker/src/jobs/checkin-jobs.ts`).             |
| Who gets it         | Every active holder of `safety.escalations`, once per check-in. The same failure also raises `job.failed` for `checkin.escalate` to holders of `jobs.read` (section 3.1).                    |
| What raised it      | `checkin.escalate`: a missed check-in that could not be escalated (the escalation's write failed). The check-in stays live and is tried again on every run; only the alert is once (P-1086). |
| What it means       | A member missed a check-in and the system could not raise the escalation that should follow (section 3.12), so nobody has been told through the usual path.                                  |
| First checks        | `GET /admin/v1/escalations` for an escalation of that meet-up (A15 is not built yet, MOD-13-ADM-01); A31 `/platform/jobs` for the `checkin.escalate` failure and its error (section 4.1).    |
| Resolve or escalate | Treat the meet-up as a missed check-in by hand until the escalation exists: owner to confirm the manual steps (the incident playbooks, section 8). Fix the job's failure as in section 4.    |
| Confirm it is over  | An escalation for the meet-up exists, or the check-in closed; `checkin.escalate` runs without failing.                                                                                       |

### 3.22 `vendor.down`

| Row                 | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Priority            | 1 (banner). Title: the vendor code only; link `/platform/vendors`, A31 (`apps/worker/src/jobs/vendor-health.ts`).                                                                                                                                                                                                                                                                                                                                                                                      |
| Who gets it         | Super admins (`apps/worker/src/platform/super-admins.ts`). Once per outage: the dedupe key names the outage's first failed probe.                                                                                                                                                                                                                                                                                                                                                                      |
| What raised it      | `vendor.health`, every minute: `vendor.down_threshold` (3) failed probes in a row for a vendor whose settings carry a `probe_url` (migration 0323, P-1087). A vendor with no `probe_url` is not probed. Redis is probed too, with one PING each run when the worker has `REDIS_URL`, as vendor `redis` (migration 0325, P-1096).                                                                                                                                                                       |
| What it means       | The vendor's service has not answered its probe for about three minutes. Features that use it may fail for members; for the OTP SMS vendor, section 6 also applies.                                                                                                                                                                                                                                                                                                                                    |
| First checks        | A31 `/platform/vendors`: the vendor's card, its health and its 24-hour rate (`apps/admin/src/routes/platform.vendors.tsx`). Then the vendor's own status page. For `redis` there is no card (Redis has no vendor settings row): this notice is the only Redis health signal; check the Redis provider's status, and expect the API's rate limiter to refuse the policies that fail closed (the lockouts and the paid-send caps, 503) and let the others through while Redis is down (DEC-002, P-1050). |
| Resolve or escalate | Most outages are the vendor's: watch for `vendor.recovered`. If the probe itself is wrong (a changed URL), fix the vendor's `probe_url` on A31 (an approved change). Telling members or support: owner to confirm.                                                                                                                                                                                                                                                                                     |
| Confirm it is over  | A `vendor.recovered` notice for the same vendor (section 3.23).                                                                                                                                                                                                                                                                                                                                                                                                                                        |

### 3.23 `vendor.recovered`

| Row                 | What to do                                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------------- |
| Priority            | 2. Title: the vendor code only; link `/platform/vendors` (`apps/worker/src/jobs/vendor-health.ts`). |
| Who gets it         | Super admins, once per outage (`super-admins.ts`).                                                  |
| What raised it      | `vendor.health`: the first good probe after a `vendor.down` outage (P-1087).                        |
| What it means       | The vendor answers its probe again.                                                                 |
| First checks        | A31 `/platform/vendors`: the vendor's health is back.                                               |
| Resolve or escalate | None. Note the outage's length for the vendor review, if the owner keeps one.                       |
| Confirm it is over  | Nothing further: this notice closes the outage.                                                     |

### 3.24 `slo.burn`

| Row                 | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | Fast burn 1 (banner; also sent by e-mail and chat, section 1); slow burn 2 (bell only). Title `fast` or `slow`; link `/overview`, the console overview with the API's health and readiness (`apps/worker/src/jobs/slo-evaluate.ts`; `apps/admin/src/routes/overview.tsx`). Follow-up: the link moves to the network page, A32, once it exists (MOD-17-ADM-01).                                                                                                                                                                                                                         |
| Who gets it         | Super admins (`apps/worker/src/platform/super-admins.ts`). Once per episode: the dedupe key names the first minute of the run of minutes in which the rule held; a minute that clears it ends the episode. An episode longer than 6 hours is raised again once per 6 hours.                                                                                                                                                                                                                                                                                                            |
| What raised it      | `slo.evaluate`, every minute, on the API's 1-minute rollups (`api_request_rollups`). Burn rate = the 5xx share of requests over a window / (1 - `alerts.slo.availability_target_pct`, 99.9). Fast: over `alerts.slo.fast_burn_rate` (14.4) on both the 60- and the 5-minute window. Slow: over `alerts.slo.slow_burn_rate` (6) on both the 360- and the 30-minute window. Neither fires unless the long window holds at least `alerts.slo.min_requests` (50) requests. The probe routes (`/health`, `/ready`, `/health/worker`) and 429 answers are left out (migration 0328; P-1089). |
| What it means       | The API is failing requests fast enough to use up its monthly error budget early: at 14.4 times, about 2% of a 30-day budget goes in an hour; at 6 times, about 5% in 6 hours. Members see errors.                                                                                                                                                                                                                                                                                                                                                                                     |
| First checks        | Sentry for the API's new errors; A31 `/platform/vendors` for a vendor that is down (section 3.22); A31 `/platform/jobs`; the hosting status (owner's account). Until A32 exists, the traffic is `GET /admin/v1/network/rollups` (`network.read`; `apps/api/src/modules/network-traffic/http/traffic-routes.ts`).                                                                                                                                                                                                                                                                       |
| Resolve or escalate | Escalate to an engineer at once for a fast burn. A rollback, a maintenance window or telling members: owner to confirm (the launch-day runbook, section 8).                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Confirm it is over  | No new `slo.burn` notice; the rollups show the 5xx share back under the target. The thresholds are admin-tunable keys on A31 `/platform/remote-config` (an approved change).                                                                                                                                                                                                                                                                                                                                                                                                           |

### 3.25 `api.error_spike`

| Row                 | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner; also sent by e-mail and chat). Title `fleet`; link `/overview` (`apps/worker/src/jobs/slo-evaluate.ts`). Follow-up: the link moves to the network page, A32, once it exists (MOD-17-ADM-01).                                                                                                                                                                                                                                                                           |
| Who gets it         | Super admins, once per episode, as section 3.24.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| What raised it      | `slo.evaluate`, every minute (OPS-06): at least `alerts.error_spike.min_requests` (50) requests in the last `alerts.error_spike.window_minutes` (5), and a 5xx share over `alerts.error_spike.rate_pct` (2%), or over `alerts.error_spike.baseline_multiplier` (3) times the share of the `alerts.error_spike.baseline_minutes` (60) before the window. A clean previous hour is no baseline: then only the 2% test applies. Probe routes and 429s are left out (migration 0328). |
| What it means       | A sudden rise in server errors across the API, usually a deploy, a database or Redis problem, or a vendor failing.                                                                                                                                                                                                                                                                                                                                                                |
| First checks        | As section 3.24: Sentry, the last deploy, A31 `/platform/vendors`, `GET /admin/v1/network/rollups` for the routes that fail.                                                                                                                                                                                                                                                                                                                                                      |
| Resolve or escalate | Escalate to an engineer. Rolling back the last deploy: owner to confirm (the launch-day runbook, section 8).                                                                                                                                                                                                                                                                                                                                                                      |
| Confirm it is over  | No new notice; the 5xx share of the last minutes is back to the usual level.                                                                                                                                                                                                                                                                                                                                                                                                      |

### 3.26 `security.mfa_gap`

| Row                 | What to do                                                                                                                                                                                                                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner; also sent by e-mail and chat). Title: the admin's id only, never the e-mail; link `/access/admins/:id`, A03 (`apps/worker/src/jobs/ops-checks.ts`).                                                                                                                                                                                    |
| Who gets it         | Super admins. Once per admin and episode: the dedupe key names the admin and their newest factor revocation (`never` when none was revoked), so a gap that lasts is raised once and a new gap later is raised again.                                                                                                                              |
| What raised it      | `ops.checks`, every 5 minutes: a row in `v_admin_mfa_gaps`, an active admin with no confirmed, unrevoked MFA factor. The view's own rule: it must be empty (`packages/db/migrations/0001_baseline_v3_4.sql`, view comment; migration 0328).                                                                                                       |
| What it means       | An active console account has no second factor. It cannot sign in (the sign-in asks for MFA), but the account should not stay active without one.                                                                                                                                                                                                 |
| First checks        | A03 `/access/admins/:id`: the admin's status and factors (`apps/admin/src/routes/access.admins.$adminId.tsx`). Was a factor just revoked, or was the admin's MFA reset? A reset revokes every factor until the next sign-in enrols one (`adminResetMfaRoute`, `packages/contracts/src/routes/admin.ts`), so a reset raises this notice by design. |
| Resolve or escalate | The admin enrols a factor at their next sign-in (`/enrol/mfa`). Otherwise a holder of `admins.manage` asks to suspend the account (`POST /admin/v1/admins/{admin_id}/suspend`, with step-up and a second admin's approval; `admin.ts`). How long an admin may stay without a factor before that: owner to confirm.                                |
| Confirm it is over  | The admin no longer appears in `v_admin_mfa_gaps`: they have a confirmed factor, or they are no longer active.                                                                                                                                                                                                                                    |

### 3.27 `db.default_partition`

| Row                 | What to do                                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Priority            | 1 (banner; also sent by e-mail and chat). Title: the partitioned table's name; link `/platform/jobs`, A31 (`apps/worker/src/jobs/ops-checks.ts`).                                                                        |
| Who gets it         | Super admins, once per table and UTC day while rows remain.                                                                                                                                                              |
| What raised it      | `ops.checks`, every 5 minutes: a row in the DEFAULT partition of one of the nine monthly-partitioned tables `partitions.ensure` keeps (`apps/worker/src/jobs/partitions-ensure.ts`; migration 0328).                     |
| What it means       | Rows arrived for a month that has no partition of its own, so they sit in the DEFAULT partition, which the monthly retention cannot detach. Usually `partitions.ensure` did not run, or a row carries a wrong timestamp. |
| First checks        | A31 `/platform/jobs`: did `partitions.ensure` (monthly, 03:00 UTC on the 1st) run and succeed? Its runs show the error if not (section 4.1).                                                                             |
| Resolve or escalate | Run `partitions.ensure` again if it failed and may run on demand (section 4.2). Moving the rows out of the DEFAULT partition is database work: escalate to an engineer.                                                  |
| Confirm it is over  | The DEFAULT partition is empty; no notice the next UTC day.                                                                                                                                                              |

### 3.28 `safety.checkin_escalate_stale`

| Row                 | What to do                                                                                                                                                                                                                                                                                                                                                      |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner; also sent by e-mail and chat). Title: the job name, `checkin.escalate`; link `/platform/jobs`, A31 (`apps/worker/src/platform/escalate-staleness.ts`).                                                                                                                                                                                               |
| Who gets it         | Holders of `safety.escalations` and super admins. Once per episode: while the job is on, the key names its last completed run; while it is switched off, one notice per UTC day (the catalogue keeps no time of the switch).                                                                                                                                    |
| What raised it      | A worker poll, every minute, reading the queue (`pgboss.job`) read-only: no completed `checkin.escalate` run for `safety.escalate_stale_minutes` (3; MOD-13-OPS-01), or the job is switched off in the catalogue, whatever the queue shows (migration 0328; P-1089). It cannot fire with the whole worker down: the worker's heartbeat covers that (section 1). |
| What it means       | Missed check-ins are not being escalated: a member who did not check in after a meet-up reaches nobody (section 3.12).                                                                                                                                                                                                                                          |
| First checks        | A31 `/platform/jobs`: is `checkin.escalate` on, failing or stuck? Its last run and error (section 4.1). Is the worker running (`/health/worker`)?                                                                                                                                                                                                               |
| Resolve or escalate | Switch the job back on, or fix its failure (section 4); escalate to an engineer at once. Watching missed check-ins by hand while it is down (`GET /admin/v1/escalations`; A15 is not built yet, MOD-13-ADM-01): owner to confirm.                                                                                                                               |
| Confirm it is over  | `checkin.escalate` completes a run every minute again; no new notice comes.                                                                                                                                                                                                                                                                                     |

### 3.29 `api.latency`

| Row                 | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner; also sent by e-mail and chat, section 1). Title: the method and route key only, for example `GET /v1/discovery/deck`; link `/overview` (`apps/worker/src/jobs/slo-evaluate.ts`). Follow-up: the link moves to the network page, A32, once it exists (MOD-17-ADM-01).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Who gets it         | Super admins. Once per route and episode, as section 3.24: the key names the route and the first minute its rule held; a minute that clears it ends the episode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| What raised it      | `slo.evaluate`, every minute, on the API's 1-minute rollups (`api_request_rollups`): a route with traffic in every minute of the last `alerts.latency.window_minutes` (15) and a p95 over its budget in each, with at least `alerts.slo.min_requests` (50) requests (429s out) in the window; a minute with no traffic breaks the run (coordinator ruling, 27 Dec 2026). Budgets: the discovery deck `alerts.latency.deck_p95_ms` (300 ms, [TR §15.1]); other GETs `alerts.latency.read_p95_ms` (200 ms) and POST, PUT, PATCH and DELETE `alerts.latency.write_p95_ms` (400 ms), MOD-00 ("API p95 reads < 200 ms, writes < 400 ms at the origin"); the member socket (`WS`) `alerts.latency.default_p95_ms` (1,000 ms). The probe routes are left out (migration 0328; P-1099). |
| What it means       | Members wait on this route at the origin. The p95 of a minute is the largest of its platform and country rows, as the network traffic store merges them, so one slow platform is enough (an exact p95 needs a histogram column, MOD-00 GAP (d)). It also includes the 429 and 5xx answers of the minute: the rollups cannot split them out. A known blind spot: at launch traffic a low-volume route rarely has a request in every minute, so it will rarely raise this alert; to revisit when traffic grows.                                                                                                                                                                                                                                                                   |
| First checks        | Sentry's traces for the route; the last deploy; A31 `/platform/vendors` and `/platform/jobs`; the database's slow queries (the hosting console, owner's account). Until A32 exists, the route's minutes are `GET /admin/v1/network/rollups` with `group_by=route` (`network.read`; `packages/contracts/src/routes/admin-network-reads.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Resolve or escalate | Escalate to an engineer. A rollback or a maintenance window: owner to confirm (the launch-day runbook, section 8).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Confirm it is over  | No new `api.latency` notice for the route; its p95 is at or under the budget again in the rollups. The budgets are admin-tunable keys on A31 `/platform/remote-config` (an approved change).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

### 3.30 `badge.sla_at_risk`

| Row                 | What to do                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner; also sent by e-mail and chat). Title: the application's id (it has no public reference), never a member's name; link `/overview` (`apps/worker/src/jobs/ops-checks.ts`). Follow-up: repoint it at the application in the badge review desk, A12, once it exists (**not built yet**, MOD-06-ADM-01).                                                                                       |
| Who gets it         | Holders of `badges.review`. Once per submission: the dedupe key names the application's id and its `submitted_at`, so a resubmission after needs-fix is raised again (coordinator ruling, 27 Dec 2026).                                                                                                                                                                                              |
| What raised it      | `ops.checks`, every 5 minutes: a `submitted` or `in_review` Black Badge application past `alerts.badge_sla.at_risk_pct` (80%) of its review SLA, the span from `submitted_at` to `sla_due_at` that the submit sets from `badge.sla_hours` (24; migrations 0001 and 0088; MOD-06 §3, "Review SLA 24 h"). A row without `sla_due_at` takes `badge.sla_hours` from its submit (migration 0328; P-1099). |
| What it means       | A paid member is close to the promised review time: at 24 hours, under 5 hours remain, and the alert stays raised once the SLA has passed.                                                                                                                                                                                                                                                           |
| First checks        | The badge queue (`GET /admin/v1/badges/queue`, oldest deadline first; `packages/contracts/src/routes/badge.ts`). Is the application claimed? Is the queue long, or are reviewers away?                                                                                                                                                                                                               |
| Resolve or escalate | A reviewer claims and decides the application (`/admin/v1/badges/{id}/claim`). A queue that cannot be cleared in time: escalate to the trust and safety lead. What members are told when the SLA is missed: owner to confirm.                                                                                                                                                                        |
| Confirm it is over  | The application is decided (approved, needs fix or not approved); the queue shows it no longer pending.                                                                                                                                                                                                                                                                                              |

### 3.31 `notifications.failure_rate`

| Row                 | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner; also sent by e-mail and chat). Title: the channel (`push`, `email`, `sms`, `whatsapp` or `in_app`); link `/platform/vendors`, A31 (`apps/worker/src/jobs/ops-checks.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Who gets it         | Super admins, once per channel and episode, as section 3.24.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| What raised it      | `ops.checks`, every 5 minutes: of a channel's `notifications` rows created in the last `alerts.notification_failures.window_minutes` (15) that reached an outcome (`sent`, `delivered`, `opened` or `failed`), more than `alerts.notification_failures.rate_pct` (5%) failed, with at least `alerts.notification_failures.min_sends` (20) of them. Rows still queued, batched or throttled, and suppressed rows (a preference, no device), are not sends. Push receipt failures are not counted: a push accepted for one device counts as sent even if a device's receipt fails later (`notification_push_tickets` is not read). Rows are windowed on `created_at`, so a row that reaches its outcome late (batched or held) can move the start of an episode, and an episode may then be raised twice. One-time code SMS are not counted: they are not `notifications` rows and are not sent yet (migration 0278) (migration 0328; P-1099). |
| What it means       | Members are not getting this channel's messages: usually the vendor (Expo for push, Resend for e-mail, Termii or Twilio for SMS) refuses or fails them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| First checks        | A31 `/platform/vendors`: is the channel's vendor down or degraded (section 3.22)? The worker's `notification failed` log lines name the error per row, never the recipient (`apps/worker/src/jobs/notifications-deliver.ts`). The vendor's status page (owner's account).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Resolve or escalate | A vendor outage: follow section 3.22. A refusal on our side (a key, a sender id, a template): escalate to an engineer. Re-sending failed messages: owner to confirm.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Confirm it is over  | No new notice for the channel; the channel's failed share of the last 15 minutes is back to 5% or less.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

### 3.32 `webhooks.signature_spike`

| Row                 | What to do                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Priority            | 1 (banner; also sent by e-mail and chat). Title: the provider (`webhook_events.provider`); link `/platform/webhooks`, A31i (`apps/worker/src/jobs/ops-checks.ts`).                                                                                                                                                                                                                                                        |
| Who gets it         | Super admins, once per provider and episode, as section 3.24.                                                                                                                                                                                                                                                                                                                                                             |
| What raised it      | `ops.checks`, every 5 minutes: `alerts.webhook_signatures.min_invalid` (10) or more `webhook_events` from one provider with `signature_valid = false`, received in the last `alerts.webhook_signatures.window_minutes` (10) (migration 0328; P-1099). It can undercount: a refused request is stored only when its event id can be read, and once per provider and event id (`apps/api/src/platform/webhooks/intake.ts`). |
| What it means       | Someone is posting forged requests to a webhook, or the provider's signing secret changed and real requests are refused. Refused requests are never processed.                                                                                                                                                                                                                                                            |
| First checks        | A31 `/platform/webhooks`: the provider's last bad signature and whether good ones still arrive (`apps/admin/src/routes/platform.webhooks.tsx`). Was the provider's secret rotated just now (owner's account)? The API's `webhook signature invalid` log lines name the provider, never a payload or header.                                                                                                               |
| Resolve or escalate | Valid requests stopped too: the secret is wrong; escalate to an engineer to update it. Valid requests still arrive: a forgery attempt; escalate to an engineer, and blocking the source at the edge: owner to confirm.                                                                                                                                                                                                    |
| Confirm it is over  | No new notice for the provider; the page shows no new bad signature.                                                                                                                                                                                                                                                                                                                                                      |

## 4. Failed jobs: reading, retrying and re-running

### 4.1 Reading the failed job

1. Open A31 `/platform/jobs` (`jobs.read`). Filter **Failing** (`apps/admin/src/routes/platform.jobs.tsx`,
   `apps/admin/src/lib/jobs.ts`).
2. Each job shows a status, first match wins: off, unknown, failing (the last run failed),
   failed runs (failures in the last 24 hours), running, healthy. Counts over 24 hours read
   "queued · running · failed" (`apps/admin/src/lib/jobs.ts`).
3. A failing job shows the last run's error message (`lastError`). The runs of one job are
   `GET /admin/v1/jobs/{name}/runs`, newest first, as long as the queue keeps them
   (`packages/contracts/src/routes/platform-admin.ts`).
4. The worker's log line for the failure carries the job, its id and the attempt; the same failure
   is in Sentry, tagged the same way (`apps/worker/src/platform/attempt.ts`).

### 4.2 Run now and retry

Both need `jobs.run`, a reason, and may ask "Confirm it's you" (`platform.jobs.tsx`). Each is a
request the worker carries out; the API answers 202 (`platform-admin.ts`).

| Rule                                                                                                                                                                                       | Source                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| A job runs on demand only when `run_now_allowed` is true, `is_destructive` is false and the job is on (rule 17).                                                                           | `apps/admin/src/lib/jobs.ts`, `domain/platform-admin.ts`         |
| A destructive job is never run on demand. The database CHECK on `worker_jobs` forbids it; the API and the worker check it again.                                                           | `domain/platform-admin.ts`, `apps/worker/src/platform/runner.ts` |
| "Retry" is offered only on a failed last run of a job that may run on demand.                                                                                                              | `apps/admin/src/lib/jobs.ts`                                     |
| One waiting request per job (run) or per failed run (retry); a second click is refused.                                                                                                    | `platform-admin-repository.ts`                                   |
| A job whose runs take parameters is never run or retried from A31. `audit.verify_chain` is filed by `POST /audit/chain-runs`; the waitlist launch message only by its approval's executor. | `packages/contracts/src/schemas/admin.ts` (`JOB_RUN_PARAMS`)     |

The **Runnable** filter on A31 lists exactly the jobs that may run on demand.

A job switched off on A31 still records its scheduled runs as completed (`skipped_inactive`)
until the worker restarts (`apps/worker/src/platform/attempt.ts`), so a completed run does not
prove the job ran. Check that the job is on before reading its last run as healthy.

### 4.3 What never to re-run

1. **A destructive job**: any purge, retention or partition drop. The page will not offer it,
   and you must not look for another way, such as editing the queue or the catalogue by hand.
   Examples named in code: `retention.purge`, `ip_rollups.purge`, `partitions.retain`
   (`apps/worker/src/jobs/retention-purge.ts`, `ip-rollups-purge.ts`, `partitions-retain.ts`).
2. **A job that failed with `invalid_payload`**: it is never retried (`attempt.ts`). A retry
   sends the same payload. Escalate to an engineer.
3. **A webhook event refused for good** (`permanent_refusal`): a replay fails the same way until
   the cause is fixed (`apps/worker/src/billing/webhooks-retry.ts`).
4. **An SMS whose outcome is unknown**: a queued SMS that already named its vendor and has no
   message id never goes to a vendor again; it ends `failed` (`send_outcome_unknown`). The member
   asks for a new code instead (TRX-158). Do not re-queue it.
5. A mistaken purge is not undone by re-running anything. It is an incident; the recovery is a
   point-in-time restore to a side database ([1MM-DB-06](../database/1MM-DB-06-DATA-PROTECTION.md)
   §10 item 6).

## 5. Restore and the quarterly restore drill

The facts are in [TR §10.3]: point-in-time restore on Neon, a nightly `pg_dump` to the `backups`
bucket kept 30 days, a monthly copy kept 12 months, a restore drill every quarter, RTO under 1
hour and RPO under 5 minutes ([1MM-DB-06](../database/1MM-DB-06-DATA-PROTECTION.md) §10).

The procedure is [1MM-DB-05](../database/1MM-DB-05-SECURITY.md) §13.3. Follow it from there; it
is not copied here. In short:

1. Restore the encrypted dump into an EMPTY database in an isolated environment, never staging,
   with `apps/worker/src/cli/restore-dump.ts`. Its header lists the settings it needs.
2. Run `apps/worker/src/cli/replay-erasures.ts --since <the dump's time> --dry-run`, check the
   counts, then run it without `--dry-run` before the database serves traffic. `failed` must be 0.
3. Record the restore as an incident or drill entry, with the counts (DB-05 §13.1 item 4).

| Step                                               | Who                                                  | Source                                                                                                         |
| -------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Hold the private key or KMS access for the restore | The owner                                            | `restore-dump.ts`; [1MM-ADR-0082](../adrs/1MM-ADR-0082-BACKUP-KEY-PAIR-BEFORE-PRODUCTION-KMS-IN-PRODUCTION.md) |
| Neon point-in-time restore and branching           | People named by the owner, with MFA (Recommendation) | DB-05 §13.1 item 4                                                                                             |
| The quarterly drill                                | Owner to confirm; first run in MOD-19-OPS-02         | [MOD-19](../execution/1MM-EXE-MOD-19-HARDENING-AND-LAUNCH.md) §8                                               |
| Drill date and record                              | Owner to confirm                                     |                                                                                                                |

The drill is done when the RTO and RPO were measured (MOD-19-OPS-02 acceptance). The drill's
isolated environment is destroyed afterwards ([1MM-DB-06](../database/1MM-DB-06-DATA-PROTECTION.md)
§10 item 5).

## 6. SMS failover for one-time codes (Termii to Twilio)

### 6.1 What the code does

1. `vendor.health` probes, every minute, each vendor whose settings carry an https `probe_url`.
   A vendor with no `probe_url` is not probed (`apps/worker/src/jobs/vendor-health.ts`, TRX-153).
2. Three remote-config keys decide the failover: `vendor.otp_sms_primary` (`termii`),
   `vendor.otp_sms_fallback` (`twilio`) and `vendor.otp_failover_threshold` (3, from 1 to 60)
   (`packages/db/src/otp-sms.ts`, TRX-153).
3. Over the primary's probes of the last day, the threshold of failures in a row turns failover
   on; the same number of good probes in a row turns it off (`otp-sms.ts`).
4. Each change raises `vendor.failover` (section 3.3).
5. Each SMS goes through the vendor `otpSmsVendor` names at that moment. There is no failover
   inside one attempt: the member's resend is a new message (TRX-158).
6. A31 `/platform/vendors` shows "<vendor> is failing" with its 24-hour rate (GAP-MOD02-76).

### 6.2 Manual steps

| Step                                                                                                                                                                                | Source                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Before go-live: Twilio's settings are sealed on the `api` and `worker` services (`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_MESSAGING_SERVICE_SID` or `TWILIO_FROM_NUMBER`) | `infra/README.md`, "Variables, staging"       |
| Before go-live: Termii's vendor card carries a `probe_url`, or no failover can happen                                                                                               | `vendor-health.ts`; the URL: owner to confirm |
| Before go-live: Termii's wallet has a balance                                                                                                                                       | `infra/README.md`, "Termii" step 5            |
| On `vendor.failover` on: check Termii's status, balance and sender ID                                                                                                               | Owner to confirm                              |
| Forcing a vendor by hand (changing `vendor.otp_sms_primary` on `/platform/remote-config`, an approved change)                                                                       | Owner to confirm whether this is allowed      |
| Telling members or support during an outage                                                                                                                                         | Owner to confirm                              |
| The OTP failover playbook of the launch-day runbook                                                                                                                                 | Not written yet (MOD-19-OPS-07, section 8)    |

## 7. Vendor spend and quota alarms (owner checklist)

The launch-day watch list includes spend alarms [TR §14] ([MOD-19](../execution/1MM-EXE-MOD-19-HARDENING-AND-LAUNCH.md)
§7.9). Nothing in the repository sets them: the owner sets each one in the vendor's own dashboard.
Amounts and recipients are the owner's; fill them in outside this repository, or leave the cells
as "set" or "not set". Never write an amount here.

| Vendor                             | What it is for                 | Where it is named                                | Alarm set | Recipient (role) |
| ---------------------------------- | ------------------------------ | ------------------------------------------------ | --------- | ---------------- |
| Railway                            | API and worker hosting         | `infra/README.md` step 1; `RAILWAY_TOKEN`        |           |                  |
| Neon                               | PostgreSQL                     | `infra/README.md` step 1; `NEON_API_KEY`         |           |                  |
| Upstash                            | Redis                          | `infra/README.md` step 1; `UPSTASH_API_KEY`      |           |                  |
| Cloudflare (R2, Pages, Zero Trust) | Storage, websites, edge        | `infra/README.md` step 1; vendor `cloudflare`    |           |                  |
| Termii                             | SMS, WhatsApp, voice codes     | vendor `termii`; `TERMII_API_KEY`                |           |                  |
| Twilio                             | SMS fallback, trusted contacts | vendor `twilio`; `TWILIO_ACCOUNT_SID`            |           |                  |
| Resend                             | E-mail                         | vendor `resend`; `RESEND_API_KEY`                |           |                  |
| Expo (EAS, push)                   | Builds, updates, push          | vendor `expo_push`; `EXPO_TOKEN`                 |           |                  |
| AWS (Rekognition, KMS)             | Face liveness, backup keys     | vendor `liveness`; `.env.example` section 5      |           |                  |
| Flutterwave                        | Web payments                   | vendor `flutterwave`; `FLUTTERWAVE_SECRET_KEY`   |           |                  |
| RevenueCat                         | Store purchases                | vendor `revenuecat`; `REVENUECAT_SECRET_API_KEY` |           |                  |
| Daily                              | Gold calls                     | vendor `daily`; `DAILY_API_KEY`                  |           |                  |
| Google Places                      | Meet-up venues                 | vendor `google_places`; `GOOGLE_PLACES_API_KEY`  |           |                  |
| PostHog                            | Product analytics              | vendor `posthog`; `POSTHOG_HOST`                 |           |                  |
| Sentry                             | Error reporting                | `infra/README.md` step 1; `SENTRY_DSN_API`       |           |                  |

The `vendor_settings` CHECK also names `whatsapp`, `stripe` and `carrier`
(`packages/db/migrations/0001_baseline_v3_4.sql`); `.env.example` has no setting for them. Whether
they need an alarm: owner to confirm. The free plans and the paid tiers for launch are in
[MOD-19](../execution/1MM-EXE-MOD-19-HARDENING-AND-LAUNCH.md) §7.3 (MOD-00 row) and
MOD-19-OPS-04.

## 8. Runbooks other tasks own

These are pointers only. None is written yet.

| Runbook                                                                                               | Who writes it                                                                                                                                                                                                     | Where it is defined                                                                                 |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Launch-day runbook: roles, go or no-go, watch list, first-hour checks, playbooks, close               | MOD-19-OPS-07, with the rollback rehearsal on staging                                                                                                                                                             | [MOD-19](../execution/1MM-EXE-MOD-19-HARDENING-AND-LAUNCH.md) §7.9 and §8                           |
| The five website runbooks [WEB §8]                                                                    | The hand-over of [WEB §8] in the MOD-15 row of the items carried forward; checked in the web final QA. The task id: owner to confirm                                                                              | [MOD-19](../execution/1MM-EXE-MOD-19-HARDENING-AND-LAUNCH.md) §6 (Operations) and §7.3 (MOD-15 row) |
| Incident playbooks: scam wave, data breach (NDPA notice within 72 hours), account takeover [TR §13.4] | MOD-19, as documents in this file; MOD-17 contributes its incident-specific sections by reference (coordinator ruling, 26 Dec 2026, recorded on DEC-045). The owner names the roles before the MOD-19 launch gate | [1MM-LOG-04](../1MM-LOG-04-OPEN-DECISIONS-AND-FOLLOW-UPS.md) DEC-045; MOD-19 §7.3 MOD-17 row        |
| The OTP failover playbook                                                                             | MOD-19-OPS-07, inside the launch-day runbook                                                                                                                                                                      | [MOD-19](../execution/1MM-EXE-MOD-19-HARDENING-AND-LAUNCH.md) §7.9                                  |

## 9. Alerts still to come

Each alert task adds its own section to section 3, in the same shape. In so far: P-1086 (#1049),
sections 3.20 and 3.21, its other checks raising `job.failed` (section 3.1); P-1087 (#1054),
sections 3.22 and 3.23 and the e-mail and chat channel (section 1); P-1096 (#1065), Redis as vendor
`redis` in section 3.22; P-1089 (migration 0328), sections 3.24 to 3.28, and `billing.role_drift` at
priority 1 (section 3.16); P-1099 (no migration; its thresholds seeded by 0328), sections 3.29 to
3.32. The one-time code SMS failure rate waits on the phone sender (migration 0278).

## 10. How to add an alert

When your task makes the code raise a new `admin_notifications` type:

1. Add one row to the table in section 2.1: type, priority, who gets it, what raised it (job or
   route, and its file), and the section number.
2. Add one section to section 3 with the same seven rows, in the same order: priority, who gets
   it, what raised it, what it means, first checks, resolve or escalate, confirm it is over.
3. Cite the source file for every fact. Name only console routes that exist in
   `apps/admin/src/routes/`, and only tools that exist in `apps/worker/src/cli/`,
   `apps/api/src/cli/` or `packages/db/src/cli/`.
4. Where a source is silent, write "owner to confirm". Where a screen is planned, write "not
   built yet" with its task id.
5. Roles only. No names, e-mail addresses, phone numbers, account ids or amounts. No unfixed
   weakness.
6. Add a change log row with your task id.

## Items for the owner to confirm

1. The on-call rota and paging outside the console (section 1; DEC-045).
2. The recipient rule of `job.failed` (GAP-MOD00-31).
3. What closes `chain.broken`, a network detection, an escalation and an unreached contact
   (sections 3.2, 3.6, 3.12, 3.13), until their screens and playbooks exist.
4. The answer to a `mismatch` translation snapshot (section 3.4).
5. The steps for an unmatched chargeback (section 3.15).
6. The quarterly drill's owner and calendar (section 5).
7. The manual failover steps and Termii's `probe_url` (section 6.2).
8. The spend alarms, their amounts and recipients, kept outside this repository (section 7).
9. The task that writes the five website runbooks (section 8).
10. Rollback and member messages on an SLO burn or a 5xx spike (sections 3.24, 3.25).
11. How long a new admin may stay without MFA, and when to suspend (section 3.26).
12. Watching missed check-ins by hand while `checkin.escalate` is down (section 3.28).
13. Rollback on a latency alert, what members are told of a missed badge SLA, re-sending failed
    messages, and blocking a webhook forger at the edge (sections 3.29 to 3.32).

## Change log

| Version | Date        | Change                                                                                                                                                                                                                                                                       |
| ------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v0.1    | 26 Dec 2026 | First version: the alerts on `develop` and the standing procedures (P-1098, TRX-872).                                                                                                                                                                                        |
| v0.2    | 26 Dec 2026 | Sections 3.20 and 3.21: the alerts P-1086 (#1049) added, at the merge with `develop` (P-1098).                                                                                                                                                                               |
| v0.3    | 26 Dec 2026 | Section 1: e-mail and chat, the worker's heartbeat; sections 3.22 and 3.23, `vendor.down` and `vendor.recovered` (P-1087). Sections 3.2, 3.10 and 3.16 describe the links P-1105 corrected.                                                                                  |
| v0.4    | 27 Dec 2026 | Section 3.22: Redis is probed as vendor `redis` (P-1096); no console card, the notice is its health signal.                                                                                                                                                                  |
| v0.5    | 27 Dec 2026 | Sections 3.24 to 3.28: `slo.burn`, `api.error_spike`, `security.mfa_gap`, `db.default_partition` and `safety.checkin_escalate_stale`; `billing.role_drift` at priority 1 (section 3.16); section 9; section 4.2, the completed runs of a switched-off job (P-1089, TRX-865). |
| v0.6    | 27 Dec 2026 | Sections 3.29 to 3.32: `api.latency`, `badge.sla_at_risk`, `notifications.failure_rate` and `webhooks.signature_spike`; their rows in section 2.1; section 9 (P-1099, TRX-873).                                                                                              |
