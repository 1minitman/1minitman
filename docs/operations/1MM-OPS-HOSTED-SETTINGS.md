# 1MM-OPS-HOSTED-SETTINGS · Hosted settings reference

|              |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Document** | 1MM-OPS-HOSTED-SETTINGS                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Status**   | Draft · v0.4 · 1 Jan 2027 (P-1442, TRX-1217)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Audience** | The owner, operators, engineers and coding agents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Owner**    | Engineering lead (code owners)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Sources**  | `apps/api/src/config/env.ts`, `apps/worker/src/config/env.ts`, `apps/mobile/app.config.ts`, `apps/mobile/src/lib/env.ts`, `apps/mobile/eas.json`, `infra/terraform/envs/staging/variables.tf`, `infra/terraform/envs/edge/variables.tf`, `.github/workflows/deploy.yml`, `.github/workflows/deploy-environment.yml`, `.github/workflows/preview.yml`, `.github/workflows/infra.yml`, `.github/workflows/infra-environment.yml`, `.github/workflows/security-txt-watch.yml`, `packages/db/migrations/0001_baseline_v3_4.sql` (`vendor_settings`), `.env.example`, `infra/README.md`, [USAGE](../USAGE.md) |
| **Related**  | [infra/README](../../infra/README.md), [1MM-OPS-RUNBOOKS](1MM-OPS-RUNBOOKS.md), [1MM-EXE-MOD-00](../execution/1MM-EXE-MOD-00-FOUNDATIONS.md), [1MM-EXE-MOD-19](../execution/1MM-EXE-MOD-19-HARDENING-AND-LAUNCH.md), [1MM-DEFERRED-GO-LIVE-DECISIONS](../1MM-DEFERRED-GO-LIVE-DECISIONS.md)                                                                                                                                                                                                                                                                                                              |

**What this document is for and when to open it.** It lists every setting the hosted system
reads: the environment variables of the API and the worker on Railway, the GitHub variables and
secrets the workflows use, the Terraform variables, the `vendor_settings` rows and the EAS
settings of the mobile builds. For each one it says which service reads it, where it is set, who
sets it, whether it is a secret, and whether production needs it. Open it before you set up an
environment, before you add or rotate a value, and when a feature answers that it is not
configured.

It holds **names only, never values**. Values live in the hosting dashboards, the Terraform
variable files and the password manager, outside this public repository.

**How it relates to the other documents.**

- [`.env.example`](../../.env.example) is the local mirror: the same names, with local values or
  blanks, for a developer's machine.
- [infra/README](../../infra/README.md) holds the procedures: the Terraform runs and credentials
  ("Terraform"), the staging Railway tables ("Variables, staging"), rotating the origin and admin
  edge secrets, the translation snapshots bucket, the messaging vendors, continuous deployment and
  the deploy switches. This document does not repeat them; it points to them.
- Production uses the same names. Its Terraform root and GitHub environment are set up under
  MOD-19-OPS-01 ([1MM-EXE-MOD-19](../execution/1MM-EXE-MOD-19-HARDENING-AND-LAUNCH.md)); until
  then, the staging rows show where each name goes.

A name marked **(pending PR #NNNN)** comes from an open pull request. It takes effect when that
pull request merges; until then it is listed so the owner can prepare the value.

## How to read the tables

| Column     | Values                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Where set  | **Railway sealed**: a sealed Railway variable on the named service. **Railway var**: a plain Railway variable. **GitHub env secret** or **GitHub env var**: set on a GitHub environment (`staging` today; `production` when it exists). **GitHub repo var**: a repository variable. **Terraform var**: a Terraform variable. **EAS env**: an EAS environment variable. **`vendor_settings`**: a database row the console edits |
| Set by     | **owner**: by hand, in the dashboard or the variable file. **Terraform**: written by `terraform apply` from a Terraform variable. **workflow**: written by a GitHub Actions workflow                                                                                                                                                                                                                                           |
| Secret     | **yes**: kept sealed or as a secret, never printed. **no**: a plain value (an id, a URL, a name). Some plain values are sealed anyway; the row says so                                                                                                                                                                                                                                                                         |
| Production | **required**: production does not launch without it. **required for** a named feature: needed when that feature is on. **optional**. **staging only** or **not in production**. **must not be set** in production. **to be decided (owner)**                                                                                                                                                                                   |

## 1. Railway: API and worker (both services)

Set each of these on both the `api` and the `worker` service. The staging values Terraform writes
are in [infra/README](../../infra/README.md), "Variables, staging".

| Name                            | Read by                                                     | Where set                    | Set by                         | Secret             | Production                                                                 |
| ------------------------------- | ----------------------------------------------------------- | ---------------------------- | ------------------------------ | ------------------ | -------------------------------------------------------------------------- |
| `APP_ENV`                       | api, worker                                                 | Railway var                  | Terraform                      | no                 | required                                                                   |
| `APP_VERSION`                   | api, worker                                                 | Railway var                  | workflow (deploy)              | no                 | optional                                                                   |
| `LOG_LEVEL`                     | api, worker                                                 | Railway var                  | Terraform                      | no                 | optional                                                                   |
| `REDIS_URL`                     | api, worker                                                 | Railway sealed               | owner                          | yes                | required                                                                   |
| `R2_ACCOUNT_ID`                 | api, worker                                                 | Railway var                  | Terraform                      | no                 | required                                                                   |
| `R2_ENDPOINT`                   | api, worker                                                 | Railway var                  | Terraform                      | no                 | required                                                                   |
| `R2_ACCESS_KEY_ID`              | api, worker (media buckets)                                 | Railway sealed               | owner                          | yes                | required                                                                   |
| `R2_SECRET_ACCESS_KEY`          | api, worker (media buckets)                                 | Railway sealed               | owner                          | yes                | required                                                                   |
| `R2_EVIDENCE_ACCESS_KEY_ID`     | api, worker (evidence storage)                              | Railway sealed               | owner                          | yes                | to be decided (owner)                                                      |
| `R2_EVIDENCE_SECRET_ACCESS_KEY` | api, worker (evidence storage)                              | Railway sealed               | owner                          | yes                | to be decided (owner)                                                      |
| `R2_BUCKET_QUARANTINE`          | api, worker                                                 | Railway var                  | Terraform                      | no                 | required                                                                   |
| `R2_BUCKET_ORIGINALS`           | api, worker                                                 | Railway var                  | Terraform                      | no                 | required                                                                   |
| `R2_BUCKET_VARIANTS`            | api, worker                                                 | Railway var                  | Terraform                      | no                 | required                                                                   |
| `R2_BUCKET_EVIDENCE`            | api, worker (evidence's clean copies; P-1258)               | Railway var                  | owner                          | no                 | optional: set before any evidence is written, or run `evidence:copy` first |
| `R2_BUCKET_EXPORTS`             | api, worker                                                 | Railway var                  | Terraform                      | no                 | required                                                                   |
| `R2_BUCKET_BACKUPS`             | api, worker                                                 | Railway var                  | Terraform                      | no                 | required                                                                   |
| `R2_BUCKET_INVOICES`            | api, worker                                                 | Railway var                  | Terraform                      | no                 | required for invoices                                                      |
| `R2_BUCKET_I18N_SNAPSHOTS`      | api, worker (translation publishing)                        | Railway var                  | Terraform                      | no                 | required for translation publishing                                        |
| `I18N_SNAPSHOT_DIR`             | api, worker (local snapshot store)                          | not set on hosts             | none                           | no                 | optional (local only)                                                      |
| `EMAIL_FROM`                    | api, worker                                                 | Railway var                  | Terraform (`email_from`)       | no                 | required                                                                   |
| `RESEND_API_KEY`                | api, worker                                                 | Railway sealed               | owner                          | yes                | required                                                                   |
| `FIELD_ENCRYPTION_KEY`          | api, worker (field encryption outside production)           | Railway sealed, staging only | owner                          | yes                | must not be set (production uses AWS KMS)                                  |
| `AWS_REGION`                    | api, worker (AWS KMS)                                       | Railway var                  | owner                          | no                 | required                                                                   |
| `AWS_ACCESS_KEY_ID`             | api, worker (AWS KMS)                                       | Railway sealed               | owner                          | yes                | required                                                                   |
| `AWS_SECRET_ACCESS_KEY`         | api, worker (AWS KMS)                                       | Railway sealed               | owner                          | yes                | required                                                                   |
| `AWS_KMS_KEY_ID`                | api, worker (AWS KMS)                                       | Railway var                  | owner                          | no (a key ARN)     | required                                                                   |
| `TERMII_API_KEY`                | api, worker (SMS)                                           | Railway sealed               | owner                          | yes                | to be decided (owner)                                                      |
| `TERMII_SENDER_ID`              | api, worker (SMS)                                           | Railway var                  | Terraform (`termii_sender_id`) | no                 | to be decided (owner)                                                      |
| `TERMII_BASE_URL`               | api, worker (SMS)                                           | Railway var                  | Terraform (`termii_base_url`)  | no                 | to be decided (owner)                                                      |
| `TWILIO_ACCOUNT_SID`            | api, worker (SMS fallback)                                  | Railway sealed               | owner                          | yes                | optional (SMS fallback)                                                    |
| `TWILIO_AUTH_TOKEN`             | api, worker (SMS fallback)                                  | Railway sealed               | owner                          | yes                | optional (SMS fallback)                                                    |
| `TWILIO_MESSAGING_SERVICE_SID`  | api, worker (SMS fallback)                                  | Railway sealed               | owner                          | no (sealed anyway) | required for Twilio SMS                                                    |
| `TWILIO_FROM_NUMBER`            | api, worker (SMS fallback outside production)               | Railway sealed               | owner                          | no (sealed anyway) | optional (not used in production)                                          |
| `ADMIN_CONSOLE_ORIGIN`          | worker (e-mail links); api (passkeys, bootstrap)            | Railway var                  | Terraform (from `pages_hosts`) | no                 | required                                                                   |
| `PUBLIC_SITE_URL`               | worker (e-mail links); api (template previews, unsubscribe) | Railway var                  | Terraform (from `pages_hosts`) | no                 | required                                                                   |
| `PUBLIC_API_URL`                | api (SMS webhook); worker (unsubscribe header)              | Railway var                  | Terraform (`api_hostname`)     | no                 | required for the unsubscribe header and the SMS webhook                    |
| `FLUTTERWAVE_SECRET_KEY`        | api, worker (web checkout, billing sync)                    | Railway sealed               | owner                          | yes                | required for web checkout                                                  |
| `TRIAL_IDENTITY_KEY`            | api, worker (web trial)                                     | Railway sealed               | owner                          | yes                | required for the web trial                                                 |
| `CLOUDFLARE_WAF_TOKEN`          | api (network WAF), worker (edge rules)                      | Railway sealed               | owner                          | yes                | required for WAF and IP rules                                              |

`CLOUDFLARE_WAF_TOKEN` is a narrow token for WAF and IP rules. It is not Terraform's account token
`CLOUDFLARE_API_TOKEN` (section 7), which never goes on Railway. The name is fixed (P-1135); the API and the
worker read it once their Cloudflare WAF and IP rule adapters land.

## 2. Railway: API only

| Name                             | Read by (api)                          | Where set                                                                          | Set by                                                   | Secret             | Production                                         |
| -------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------ | -------------------------------------------------- |
| `API_PORT`                       | server start                           | Railway var                                                                        | Terraform                                                | no                 | optional (default 4000)                            |
| `PASSWORD_HASH_CONCURRENCY`      | password hashing (P-1151)              | Railway var                                                                        | owner                                                    | no                 | optional (unset: the CPUs, at most 4; 64 MiB each) |
| `DATABASE_URL`                   | server start                           | Railway sealed                                                                     | owner                                                    | yes                | required                                           |
| `ADMIN_DATABASE_URL`             | server start                           | Railway sealed                                                                     | owner                                                    | yes                | required                                           |
| `DATABASE_POOL_MAX`              | member database pool (P-1271)          | Railway var                                                                        | owner                                                    | no                 | optional (unset: 10 per instance)                  |
| `ADMIN_DATABASE_POOL_MAX`        | admin database pool (P-1271)           | Railway var                                                                        | owner                                                    | no                 | optional (unset: 5 per instance)                   |
| `CORS_ALLOWED_ORIGINS`           | HTTP app                               | Railway var                                                                        | Terraform (`cors_allowed_origins` and the Pages origins) | no                 | required                                           |
| `ORIGIN_SHARED_SECRET`           | origin lock                            | Railway sealed; also a Worker binding through Terraform var `origin_shared_secret` | owner                                                    | yes                | required                                           |
| `TRUST_EDGE_CITY_HEADER`         | HTTP app                               | Railway var                                                                        | owner                                                    | no                 | optional                                           |
| `ADMIN_EDGE_SECRET`              | admin edge check                       | Railway sealed; also a Worker binding through Terraform var `admin_edge_secret`    | owner                                                    | yes                | required for the admin console                     |
| `REDIRECT_EVENTS_SECRET`         | redirect events                        | Railway sealed (section 4: no second copy yet)                                     | owner                                                    | yes                | required for redirect events                       |
| `CMS_BUILD_TOKEN`                | CMS publishing                         | Railway sealed                                                                     | owner                                                    | yes                | required for CMS publishing                        |
| `CMS_PREVIEW_SECRET`             | CMS preview                            | Railway sealed                                                                     | owner                                                    | yes                | required for CMS preview                           |
| `CMS_PREVIEW_ORIGIN`             | CMS preview links (`url`, P-1442)      | Railway var                                                                        | owner (Terraform once P-1444 lands)                      | no                 | optional (unset: a preview link has no `url`)      |
| `RESEND_WEBHOOK_SECRET`          | Resend webhook                         | Railway sealed                                                                     | owner                                                    | yes                | required for e-mail delivery events                |
| `TERMII_SECRET_KEY`              | Termii webhook                         | Railway sealed                                                                     | owner                                                    | yes                | to be decided (owner)                              |
| `REVENUECAT_WEBHOOK_AUTH`        | RevenueCat webhook                     | Railway sealed                                                                     | owner                                                    | yes                | required for store billing                         |
| `FLUTTERWAVE_WEBHOOK_HASH`       | Flutterwave webhook                    | Railway sealed                                                                     | owner                                                    | yes                | required for web checkout                          |
| `BILLING_WEB_URL`                | web checkout                           | Railway var                                                                        | owner                                                    | no                 | required for web checkout                          |
| `SIM_SWAP_SIGNAL`                | SIM-swap check                         | Railway var                                                                        | owner                                                    | no                 | optional (default off)                             |
| `JWT_PRIVATE_KEY`                | member tokens                          | Railway sealed                                                                     | owner                                                    | yes                | required                                           |
| `JWT_PUBLIC_KEY`                 | member tokens                          | Railway sealed                                                                     | owner                                                    | no (sealed anyway) | required                                           |
| `GOOGLE_OAUTH_WEB_CLIENT_ID`     | Google sign-in                         | Railway var                                                                        | owner                                                    | no                 | required for Google sign-in                        |
| `GOOGLE_OAUTH_IOS_CLIENT_ID`     | Google sign-in                         | Railway var                                                                        | owner                                                    | no                 | required for Google sign-in                        |
| `GOOGLE_OAUTH_ANDROID_CLIENT_ID` | Google sign-in                         | Railway var                                                                        | owner                                                    | no                 | required for Google sign-in                        |
| `APPLE_SERVICES_ID`              | Apple sign-in                          | Railway var                                                                        | owner                                                    | no                 | required for Apple sign-in                         |
| `APPLE_APP_BUNDLE_ID`            | Apple sign-in                          | Railway var                                                                        | owner                                                    | no                 | required for Apple sign-in                         |
| `PUBLIC_FORM_TOKEN_KEY`          | public forms                           | Railway sealed                                                                     | owner                                                    | yes                | required for public forms                          |
| `PWNED_RANGE_URL`                | password breach check (local override) | not set on hosts                                                                   | none                                                     | no                 | must not be set (local only)                       |
| `SENTRY_DSN_API`                 | error reporting                        | Railway sealed                                                                     | owner                                                    | yes (low)          | optional                                           |
| `SENTRY_TRACES_SAMPLE_RATE`      | error reporting                        | Railway var                                                                        | owner                                                    | no                 | optional                                           |
| `NODE_ENV`                       | test-only response check               | the container image                                                                | workflow (image build)                                   | no                 | set by the image                                   |

## 3. Railway: worker only

| Name                            | Read by (worker)                 | Where set                     | Set by                          | Secret    | Production                       |
| ------------------------------- | -------------------------------- | ----------------------------- | ------------------------------- | --------- | -------------------------------- |
| `WORKER_DATABASE_URL`           | worker start                     | Railway sealed                | owner                           | yes       | required                         |
| `WORKER_DATABASE_POOL_MAX`      | worker database pool (P-1271)    | Railway var                   | owner                           | no        | optional (unset: 4 per instance) |
| `QUEUE_DATABASE_URL`            | job queue                        | Railway sealed                | owner                           | yes       | required                         |
| `BACKUP_DATABASE_URL`           | backups                          | Railway sealed                | owner                           | yes       | required for backups             |
| `PG_DUMP_PATH`                  | backups                          | Railway var                   | owner                           | no        | optional                         |
| `R2_BACKUPS_ACCESS_KEY_ID`      | backups, erasure log             | Railway sealed                | owner                           | yes       | required for backups             |
| `R2_BACKUPS_SECRET_ACCESS_KEY`  | backups, erasure log             | Railway sealed                | owner                           | yes       | required for backups             |
| `ERASURE_LOG_HMAC_KEY`          | erasure log                      | Railway sealed                | owner                           | yes       | required                         |
| `ERASURE_LOG_HMAC_KEY_PREVIOUS` | erasure log                      | Railway sealed                | owner                           | yes       | optional (key rotation only)     |
| `BACKUP_ENCRYPTION`             | backups                          | Railway var                   | Terraform                       | no        | required (`kms` in production)   |
| `BACKUP_PUBLIC_KEY`             | backups                          | Railway var                   | Terraform (`backup_public_key`) | no        | to be decided (owner)            |
| `BACKUP_PRIVATE_KEY`            | restore tool                     | never on a host; kept offline | owner                           | yes       | must not be set                  |
| `SENTRY_DSN_WORKER`             | error reporting                  | Railway sealed                | owner                           | yes (low) | optional                         |
| `ALERTS_EMAIL_TO`               | alert e-mail                     | Railway var                   | owner                           | no        | to be decided (owner)            |
| `ALERTS_EMAIL_FROM`             | alert e-mail                     | Railway var                   | owner                           | no        | to be decided (owner)            |
| `ALERTS_CHAT_WEBHOOK_URL`       | alert chat                       | Railway sealed                | owner                           | yes       | optional                         |
| `EXPO_PUSH_ACCESS_TOKEN`        | push notifications               | Railway sealed                | owner                           | yes       | optional                         |
| `REVENUECAT_SECRET_API_KEY`     | store billing sync               | Railway sealed                | owner                           | yes       | required for store billing       |
| `SITE_BUILD_GITHUB_TOKEN`       | website publishing from the CMS  | Railway sealed                | owner                           | yes       | required for website publishing  |
| `SITE_BUILD_GITHUB_REPOSITORY`  | website publishing               | Railway var                   | owner                           | no        | required for website publishing  |
| `SITE_BUILD_WORKFLOW`           | website publishing               | Railway var                   | owner                           | no        | required for website publishing  |
| `SITE_BUILD_REF`                | website publishing               | Railway var                   | owner                           | no        | required for website publishing  |
| `CLOUDFLARE_SITE_TOKEN`         | website publish, rollback, purge | Railway sealed                | owner                           | yes       | required for website publishing  |
| `CLOUDFLARE_ACCOUNT_ID`         | website publishing               | Railway var                   | owner                           | no        | required for website publishing  |
| `CLOUDFLARE_PAGES_PROJECT_SITE` | website publishing               | Railway var                   | owner                           | no        | required for website publishing  |
| `CF_ACCESS_CLIENT_ID`           | website publishing behind Access | Railway sealed, staging only  | owner (from a Terraform output) | yes       | not in production                |
| `CF_ACCESS_CLIENT_SECRET`       | website publishing behind Access | Railway sealed, staging only  | owner (from a Terraform output) | yes       | not in production                |

The `SITE_BUILD_*`, `CLOUDFLARE_SITE_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
`CLOUDFLARE_PAGES_PROJECT_SITE` and `CF_ACCESS_CLIENT_*` names are read by the worker's website
deployer (P-1128, MOD-15-OPS-01). Each is optional at start; `site.publish` uses the real deployer
once every one but the `CF_ACCESS_CLIENT_*` pair, `PUBLIC_SITE_URL` and
`vendor_settings.cloudflare.zone_id` are set, and the placeholder before that, which keeps publish
runs queued outside local, dev and test. The `CF_ACCESS_CLIENT_*` pair is used when set.

## 4. Cloudflare Pages: website function

| Name                     | Read by                                                      | Where set                                                                                           | Set by | Secret | Production            |
| ------------------------ | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ------ | ------ | --------------------- |
| `REDIRECT_EVENTS_SECRET` | nothing yet: no website Pages Function sends redirect events | the site's Cloudflare Pages project environment (`1minitman-<env>-site`), once that function exists | owner  | yes    | not needed until then |

Today only the API reads `REDIRECT_EVENTS_SECRET` (section 2): `POST /public/v1/redirect-events` answers 503 while it is unset. The website is a static build with no Pages Function, and the edge counter that would send `/get` and QR counts to that route is not built (GAP-MOD15-40). When it is, the site's Pages project gets the same value as the API's, and this row becomes required for redirect events.

## 5. GitHub repository variables (switches)

The switches are described in [infra/README](../../infra/README.md), "Deploy switches" and
"Terraform in Actions".

| Name                        | Read by                     | Where set       | Set by | Secret | Production                        |
| --------------------------- | --------------------------- | --------------- | ------ | ------ | --------------------------------- |
| `STAGING_DEPLOY_ENABLED`    | `deploy.yml`, `preview.yml` | GitHub repo var | owner  | no     | not in production (switch)        |
| `PRODUCTION_DEPLOY_ENABLED` | `deploy.yml`                | GitHub repo var | owner  | no     | required (to deploy production)   |
| `INFRA_ACTIONS`             | `infra.yml`                 | GitHub repo var | owner  | no     | optional (Terraform from Actions) |
| `SECURITY_TXT_SITE_URL`     | `security-txt-watch.yml`    | GitHub repo var | owner  | no     | optional (the watch job)          |

## 6. GitHub environments: deploy, smoke check and Pages builds

Set on the `staging` environment today, and on `production` when it exists. The deploy itself is
described in [infra/README](../../infra/README.md), "Continuous deployment" and "Cloudflare Pages
and staging protection".

| Name                                      | Read by                                     | Where set                       | Set by                          | Secret                       | Production                      |
| ----------------------------------------- | ------------------------------------------- | ------------------------------- | ------------------------------- | ---------------------------- | ------------------------------- |
| `DATABASE_MIGRATION_URL`                  | deploy: migrations                          | GitHub env secret               | owner                           | yes                          | required                        |
| `RAILWAY_PROJECT_TOKEN`                   | deploy: Railway                             | GitHub env secret               | owner                           | yes                          | required                        |
| `STAGING_API_URL`                         | deploy: smoke check                         | GitHub env var                  | owner                           | no                           | staging only                    |
| `STAGING_ORIGIN_URL`                      | deploy: smoke check                         | GitHub env var                  | owner                           | no                           | staging only                    |
| `R2_ENDPOINT`                             | deploy: smoke check                         | GitHub env var                  | owner                           | no                           | staging only                    |
| `R2_BUCKET_QUARANTINE`                    | deploy: smoke check                         | GitHub env var                  | owner                           | no                           | staging only                    |
| `R2_ACCESS_KEY_ID`                        | deploy: smoke check                         | GitHub env secret               | owner                           | yes                          | staging only                    |
| `R2_SECRET_ACCESS_KEY`                    | deploy: smoke check                         | GitHub env secret               | owner                           | yes                          | staging only                    |
| `CLOUDFLARE_ACCOUNT_ID`                   | deploy, previews, website publishing: Pages | GitHub env secret               | owner                           | no (an id, kept as a secret) | required                        |
| `CLOUDFLARE_PAGES_API_TOKEN`              | deploy, previews, website publishing: Pages | GitHub env secret               | owner                           | yes                          | required                        |
| `VITE_API_URL`                            | admin and web builds                        | GitHub env var                  | owner                           | no                           | required                        |
| `PUBLIC_API_URL`                          | website build                               | GitHub env var                  | owner                           | no                           | required                        |
| `PUBLIC_SITE_URL`                         | website and web builds                      | GitHub env var                  | owner                           | no                           | required                        |
| `CF_ACCESS_CLIENT_ID`                     | deploy: deployed-header check behind Access | GitHub env secret, staging      | owner (from a Terraform output) | yes                          | not in production               |
| `CF_ACCESS_CLIENT_SECRET`                 | deploy: deployed-header check behind Access | GitHub env secret, staging      | owner (from a Terraform output) | yes                          | not in production               |
| `ADMIN_CONSOLE_ORIGIN` (pending PR #1081) | deploy: deployed-header check (console)     | GitHub env var                  | owner                           | no                           | required                        |
| `WEB_APP_ORIGIN` (pending PR #1081)       | deploy: deployed-header check (web app)     | GitHub env var                  | owner                           | no                           | required                        |
| `CMS_BUILD_TOKEN` (pending PR #1089)      | website publishing workflow                 | GitHub env secret               | owner                           | yes                          | required for website publishing |
| `VITE_APP_ENV`                            | admin and web builds                        | GitHub env var, per environment | workflow                        | no                           | required                        |
| `VITE_RELEASE`                            | admin and web builds                        | set from the commit             | workflow                        | no                           | optional (release tagging)      |
| `VITE_SENTRY_DSN`                         | web build (error reporting)                 | GitHub env var                  | owner                           | no (a public DSN)            | optional                        |
| `VITE_ADMIN_SENTRY_DSN`                   | admin build (error reporting)               | GitHub env var                  | owner                           | no (a public DSN)            | optional                        |

## 7. GitHub environments: Terraform in Actions

Set on `infra-staging`, `infra-staging-plan`, `infra-edge` and `infra-edge-plan`. They matter
only when `INFRA_ACTIONS` is on; the procedure is in [infra/README](../../infra/README.md),
"Terraform in Actions".

| Name                          | Read by                                   | Where set                    | Set by | Secret | Production                        |
| ----------------------------- | ----------------------------------------- | ---------------------------- | ------ | ------ | --------------------------------- |
| `TF_BACKEND_HCL`              | Terraform workflow: state backend         | GitHub env secret            | owner  | yes    | required for Terraform in Actions |
| `TF_VARS`                     | Terraform workflow: variable values       | GitHub env secret            | owner  | yes    | required for Terraform in Actions |
| `AWS_ACCESS_KEY_ID`           | Terraform workflow: state bucket          | GitHub env secret            | owner  | yes    | required for Terraform in Actions |
| `AWS_SECRET_ACCESS_KEY`       | Terraform workflow: state bucket          | GitHub env secret            | owner  | yes    | required for Terraform in Actions |
| `CLOUDFLARE_API_TOKEN`        | Terraform workflow: Cloudflare account    | GitHub env secret            | owner  | yes    | required for Terraform in Actions |
| `NEON_API_KEY`                | Terraform workflow: Neon                  | GitHub env secret            | owner  | yes    | required for Terraform in Actions |
| `UPSTASH_EMAIL`               | Terraform workflow: Upstash               | GitHub env secret            | owner  | yes    | required for Terraform in Actions |
| `UPSTASH_API_KEY`             | Terraform workflow: Upstash               | GitHub env secret            | owner  | yes    | required for Terraform in Actions |
| `RAILWAY_TOKEN`               | Terraform workflow: Railway               | GitHub env secret            | owner  | yes    | required for Terraform in Actions |
| `TF_VAR_admin_edge_secret`    | Terraform workflow: staging plan          | GitHub env secret, plan only | owner  | yes    | required for Terraform in Actions |
| `TF_VAR_origin_shared_secret` | Terraform workflow: staging plan          | GitHub env secret, plan only | owner  | yes    | required for Terraform in Actions |
| `TF_VAR_origin_secrets`       | Terraform workflow: edge plan             | GitHub env secret, plan only | owner  | yes    | required for Terraform in Actions |
| `TF_PLAN_KEY`                 | Terraform workflow: saved plan encryption | GitHub env secret            | owner  | yes    | required for Terraform in Actions |

The AWS names here open the Terraform state bucket. They are a different credential from the
runtime AWS names in section 1, which reach AWS KMS.

## 8. Terraform: staging root (`infra/terraform/envs/staging`)

The owner sets these in the variable file, as `TF_VAR_` variables in the shell, or in `TF_VARS`
for Actions ([infra/README](../../infra/README.md), "Credentials" and "Terraform in Actions").
Terraform then writes the Railway and Cloudflare values that come from them.

| Name                           | Feeds                                                                       | Where set     | Set by | Secret | Production                     |
| ------------------------------ | --------------------------------------------------------------------------- | ------------- | ------ | ------ | ------------------------------ |
| `cloudflare_account_id`        | R2, Pages, Access, Workers; Railway `R2_ACCOUNT_ID`                         | Terraform var | owner  | no     | required                       |
| `zone_name`                    | zone lookup, DNS                                                            | Terraform var | owner  | no     | required                       |
| `api_hostname`                 | Railway domain, DNS, Worker `API_ORIGIN` and `CONFIG_URL`; `PUBLIC_API_URL` | Terraform var | owner  | no     | required                       |
| `bucket_prefix`                | Railway `R2_BUCKET_*`                                                       | Terraform var | owner  | no     | required (a production prefix) |
| `neon_org_id`                  | Neon project                                                                | Terraform var | owner  | no     | optional                       |
| `railway_workspace_id`         | Railway project                                                             | Terraform var | owner  | no     | optional                       |
| `railway_region`               | Railway services                                                            | Terraform var | owner  | no     | optional                       |
| `origin_check_subdomain`       | Railway service domain for the smoke check                                  | Terraform var | owner  | no     | optional                       |
| `railway_domain_verification`  | DNS TXT record                                                              | Terraform var | owner  | no     | optional                       |
| `cors_allowed_origins`         | api `CORS_ALLOWED_ORIGINS`                                                  | Terraform var | owner  | no     | required                       |
| `backup_public_key`            | worker `BACKUP_PUBLIC_KEY`                                                  | Terraform var | owner  | no     | to be decided (owner)          |
| `pages_hosts`                  | Pages domains, DNS, Access; `ADMIN_CONSOLE_ORIGIN`, `PUBLIC_SITE_URL`       | Terraform var | owner  | no     | required                       |
| `access_allowed_emails`        | Access policies                                                             | Terraform var | owner  | yes    | not in production              |
| `access_allowed_email_domains` | Access policies                                                             | Terraform var | owner  | yes    | not in production              |
| `access_session_duration`      | Access                                                                      | Terraform var | owner  | no     | not in production              |
| `access_header_check_token`    | the `header-check` Access service token (website; web app pending PR #1090) | Terraform var | owner  | no     | not in production              |
| `mail_dns_records`             | DNS for Resend                                                              | Terraform var | owner  | no     | required                       |
| `email_from`                   | api and worker `EMAIL_FROM`                                                 | Terraform var | owner  | no     | required                       |
| `termii_sender_id`             | `TERMII_SENDER_ID`                                                          | Terraform var | owner  | no     | to be decided (owner)          |
| `termii_base_url`              | `TERMII_BASE_URL`                                                           | Terraform var | owner  | no     | to be decided (owner)          |
| `admin_edge_secret`            | Worker binding `ADMIN_EDGE_SECRET`                                          | Terraform var | owner  | yes    | required for the admin console |
| `origin_shared_secret`         | Worker bindings `ORIGIN_SHARED_SECRET`                                      | Terraform var | owner  | yes    | required                       |
| `site_maintenance_edge`        | website maintenance Worker                                                  | Terraform var | owner  | no     | optional                       |
| `location_echo_edge`           | location echo Worker                                                        | Terraform var | owner  | no     | optional                       |
| `site_maintenance_paths`       | maintenance Worker routes, `FORMS` binding                                  | Terraform var | owner  | no     | optional                       |

## 9. Terraform: edge root (`infra/terraform/envs/edge`)

| Name                       | Feeds                                             | Where set     | Set by | Secret | Production          |
| -------------------------- | ------------------------------------------------- | ------------- | ------ | ------ | ------------------- |
| `zone_name`                | zone lookup                                       | Terraform var | owner  | no     | required            |
| `zone_settings`            | zone settings (TLS mode and others; has defaults) | Terraform var | owner  | no     | required (defaults) |
| `origin_hosts`             | origin-secret Transform Rule                      | Terraform var | owner  | no     | required            |
| `origin_secrets`           | Transform Rule header value                       | Terraform var | owner  | yes    | required            |
| `waf_custom_rules`         | WAF ruleset                                       | Terraform var | owner  | no     | optional            |
| `visitor_location_headers` | managed transforms                                | Terraform var | owner  | no     | optional            |
| `staff_mail_subdomain`     | e-mail routing DNS                                | Terraform var | owner  | no     | optional            |
| `staff_mail_local_part`    | e-mail routing                                    | Terraform var | owner  | no     | optional            |
| `staff_mail_destination`   | e-mail routing address                            | Terraform var | owner  | yes    | optional            |

## 10. `vendor_settings` rows

The console's vendor cards edit these rows. A `secret_ref` is a reference to where a secret is
kept, never the secret itself; the environment variables above hold the values.

| Name                                                     | Read by                                       | Where set         | Set by | Secret           | Production                    |
| -------------------------------------------------------- | --------------------------------------------- | ----------------- | ------ | ---------------- | ----------------------------- |
| `vendor_settings` `cloudflare`: `settings.zone_id`       | WAF and IP rule adapters (planned)            | `vendor_settings` | owner  | no               | required for WAF and IP rules |
| `vendor_settings` `cloudflare`: `secret_ref`             | WAF and IP rule adapters (planned)            | `vendor_settings` | owner  | no (a reference) | required for WAF and IP rules |
| `vendor_settings` `secret_ref` of the other vendor cards | none yet (the environment variables are used) | `vendor_settings` | owner  | no (a reference) | optional                      |

## 11. EAS: mobile builds

The mobile build steps are in [USAGE](../USAGE.md).

| Name                                     | Read by                      | Where set                 | Set by                      | Secret            | Production                  |
| ---------------------------------------- | ---------------------------- | ------------------------- | --------------------------- | ----------------- | --------------------------- |
| `APP_ENV`                                | mobile app config            | `eas.json` build profiles | the repository (`eas.json`) | no                | required                    |
| `EXPO_PUBLIC_API_URL`                    | mobile app                   | EAS env                   | owner                       | no                | required                    |
| `EXPO_PUBLIC_SENTRY_DSN`                 | mobile app (error reporting) | EAS env                   | owner                       | no (a public DSN) | optional                    |
| `EXPO_PUBLIC_GOOGLE_OAUTH_WEB_CLIENT_ID` | mobile app (Google sign-in)  | EAS env                   | owner                       | no                | required for Google sign-in |
| `EXPO_PUBLIC_GOOGLE_OAUTH_IOS_CLIENT_ID` | mobile app (Google sign-in)  | EAS env                   | owner                       | no                | required for Google sign-in |
| `APP_IOS_BUNDLE_ID`                      | mobile app config            | EAS env                   | owner                       | no                | required                    |
| `APP_ANDROID_PACKAGE`                    | mobile app config            | EAS env                   | owner                       | no                | required                    |
| `SENTRY_AUTH_TOKEN`                      | mobile build (source maps)   | EAS env, secret           | owner                       | yes               | optional                    |
| `SENTRY_ORG`                             | mobile build (source maps)   | EAS env                   | owner                       | no                | optional                    |
| `SENTRY_PROJECT`                         | mobile build (source maps)   | EAS env                   | owner                       | no                | optional                    |

## 12. Names reserved for later features

These names appear in `.env.example` or the setup notes, but no code reads them yet. Set them
when the feature that reads them lands; that task moves the row into its section.

| Name                                         | For                              | Where set (when read) | Set by | Secret                | Production            |
| -------------------------------------------- | -------------------------------- | --------------------- | ------ | --------------------- | --------------------- |
| `VITE_POSTHOG_KEY`                           | web analytics                    | GitHub env var        | owner  | no (a public key)     | optional              |
| `PUBLIC_POSTHOG_KEY`                         | website analytics                | GitHub env var        | owner  | no (a public key)     | optional              |
| `PUBLIC_SENTRY_DSN`                          | website error reporting          | GitHub env var        | owner  | no (a public DSN)     | optional              |
| `VITE_FLUTTERWAVE_PUBLIC_KEY`                | web checkout                     | GitHub env var        | owner  | no (a public key)     | optional              |
| `EXPO_PUBLIC_GOOGLE_OAUTH_ANDROID_CLIENT_ID` | mobile Google sign-in on Android | EAS env               | owner  | no                    | optional              |
| `EXPO_PUBLIC_REVENUECAT_IOS_KEY`             | mobile store billing (iOS)       | EAS env               | owner  | no (a public SDK key) | to be decided (owner) |
| `EXPO_PUBLIC_REVENUECAT_ANDROID_KEY`         | mobile store billing (Android)   | EAS env               | owner  | no (a public SDK key) | to be decided (owner) |
| `EXPO_PUBLIC_POSTHOG_KEY`                    | mobile analytics                 | EAS env               | owner  | no (a public key)     | optional              |

Out of scope: names used only by command-line tools, tests and local scripts (for example the
restore and launch-audit database URLs), and the Worker bindings and outputs Terraform manages by
itself (`API_ORIGIN`, `CONFIG_URL`, `FORMS`, the Access service token outputs).

## 13. Items for the owner to decide

1. Whether production needs separate evidence storage keys (`R2_EVIDENCE_ACCESS_KEY_ID`,
   `R2_EVIDENCE_SECRET_ACCESS_KEY`) and an evidence bucket (`R2_BUCKET_EVIDENCE`, GAP-MOD04-57)
   (section 1). **Rule (P-1258):** set `R2_BUCKET_EVIDENCE` on the API and the worker before any
   evidence is written on that environment (production: before launch). On one that already holds
   evidence (staging), first run `pnpm --filter @1minitman/worker evidence:copy --bucket <name>`
   (a dry run, then `--apply`; it copies and checks each object, never moves or deletes); deleting
   the old copies from the originals bucket is a separate, later step under the retention rules.
2. Whether Termii is set for launch (`TERMII_API_KEY`, `TERMII_SENDER_ID`, `TERMII_BASE_URL`,
   `TERMII_SECRET_KEY`) (sections 1, 2 and 8).
3. Whether production sets `BACKUP_PUBLIC_KEY` (`backup_public_key`) (sections 3 and 8).
4. Whether launch alerting sends e-mail (`ALERTS_EMAIL_TO`, `ALERTS_EMAIL_FROM`) (section 3).
5. When the mobile RevenueCat keys are set (section 12).

## 14. Changing this document

1. A task that adds, renames or removes a hosted setting updates its row here, `.env.example`,
   and, for a Railway or Terraform value, the table in [infra/README](../../infra/README.md).
2. Names only. No values, account ids, hostnames of private systems or e-mail addresses.
3. Keep it a reference: what exists, where it is set, who sets it and whether production needs it.
4. A name from an open pull request is marked "(pending PR #NNNN)"; the marker goes when the pull
   request merges.
5. Add a change log row with your task id.

## Change log

| Version | Date        | Change                                                                                                                                                              |
| ------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v0.1    | 27 Dec 2026 | First version: every hosted setting, grouped by service, from the P-1130 survey (P-1134, TRX-908).                                                                  |
| v0.2    | 27 Dec 2026 | The website deployer and WAF token names are on develop (#1088, #1091): their pending markers go (P-1164, TRX-938).                                                 |
| v0.3    | 28 Dec 2026 | Terraform sets `R2_BUCKET_I18N_SNAPSHOTS` and `PUBLIC_API_URL` on both services, and `ADMIN_CONSOLE_ORIGIN` and `PUBLIC_SITE_URL` on the api too (P-1169, TRX-943). |
| v0.4    | 1 Jan 2027  | `CMS_PREVIEW_ORIGIN` added: the preview project's origin, the base of a preview link's `url` (P-1442, TRX-1217).                                                    |
