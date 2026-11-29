# Infrastructure

Hosting decisions are fixed (OD-06, OD-11): Cloudflare free plan at the edge, Railway for the API and
worker (EU West), Neon PostgreSQL + PostGIS and Upstash Redis (Frankfurt), Cloudflare R2 for media.

| Path                                      | What it is                                                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `docker/service.Dockerfile`               | Image for the API and the worker (`--build-arg SERVICE=api` or `worker`); the worker image adds the PostgreSQL 16 client |
| `railway/api.json`, `railway/worker.json` | Railway config-as-code: build and deploy settings. Terraform points each service at its file (`config_path`)             |

## Terraform (`MOD-00-OPS-01`)

`terraform/` describes the Cloudflare, Neon and Upstash resources [TR §4.3]. There is no AWS
resource: the KMS key and the Rekognition role are created only at production go-live
(`MOD-19-OPS-01`, Rekognition with Black Badge), per 1MM-ADR-0083.

| Path                                | What it is                                                                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `terraform/modules/r2_buckets`      | The five private buckets (EU jurisdiction) with a name prefix; `exports` 7 days, `backups` `daily/` 30 days, `monthly/` 365 |
| `terraform/modules/neon_project`    | One Neon project, PostgreSQL 16, aws-eu-central-1. Extensions come from migration 0001, roles from `pnpm db:roles`          |
| `terraform/modules/upstash_redis`   | One Upstash Redis database, primary region eu-central-1, TLS                                                                |
| `terraform/modules/cloudflare_edge` | Zone-wide: zone settings, WAF custom rules (none yet), the rule that sets `X-Origin-Secret` per API host                    |
| `terraform/envs/edge`               | Root applied once per zone (Cloudflare keeps one entry-point ruleset per phase per zone)                                    |
| `terraform/modules/railway_app`     | Railway project, `api` and `worker` services (EU West), the API's custom and origin-check domains, plain variables (OPS-02) |
| `terraform/envs/staging`            | Root for staging: buckets, Neon, Upstash, Railway, the proxied API record. Production becomes `envs/production`             |

Cloudflare Pages projects and their records belong to `MOD-00-OPS-04`; IP Access Rules to MOD-17
(`ip_rules.sync`). Open choices and owner inputs are GAP-MOD00-41 in the MOD-00 plan.

Providers are pinned exactly in each root's `versions.tf`, and each root commits its
`.terraform.lock.hcl` (hashes for linux_amd64, darwin_arm64, darwin_amd64). CI (job `terraform`)
runs `fmt -check`, `init -backend=false -lockfile=readonly` and `validate`; it never plans or
applies and holds no credentials.

### Credentials

Only from the environment, never in a file:

| Name                                         | Used by                       | Source                                                            |
| -------------------------------------------- | ----------------------------- | ----------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`                       | Cloudflare provider           | GitHub `staging` secret of the same name                          |
| `TF_VAR_cloudflare_account_id`               | `envs/staging`                | GitHub `staging` secret `CLOUDFLARE_ACCOUNT_ID`                   |
| `NEON_API_KEY`                               | Neon provider                 | GitHub `staging` secret of the same name                          |
| `RAILWAY_TOKEN`                              | Railway provider              | Owner input: a Railway account or workspace token (not CI's)      |
| `UPSTASH_EMAIL`, `UPSTASH_API_KEY`           | Upstash provider              | `UPSTASH_API_KEY` exists; `UPSTASH_EMAIL` is owner input          |
| `TF_VAR_origin_secrets`                      | `envs/edge`                   | `{ staging = "<ORIGIN_SHARED_SECRET>" }`, the value Railway holds |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | S3 backend (the state bucket) | An R2 API token limited to the state bucket                       |

Non-secret inputs (zone, host names) go in a local `terraform.tfvars`, copied from
`terraform.tfvars.example`. `*.tfvars`, `backend.hcl`, `.terraform/` and `*.tfstate*` are ignored.

### Terraform state

**Recommendation** (zero cost, GAP-MOD00-41 (h)): an R2 bucket created by hand, reached through
the S3 backend. One-time bootstrap by the owner:

1. In the Cloudflare dashboard, R2: create a private bucket for state (EU jurisdiction), for
   example `terraform-state`. Terraform never manages its own state bucket.
2. R2, Manage API tokens: create a token with Object Read & Write on that bucket only. Keep its
   access key id and secret in the password manager.
3. In each root, copy `backend.hcl.example` to `backend.hcl` and fill `bucket` and the endpoint
   (`https://<account id>.eu.r2.cloudflarestorage.com` for the EU jurisdiction).
4. `export AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=…`, then
   `terraform init -backend-config=backend.hcl`.

Each root has its own key (`edge/terraform.tfstate`, `staging/terraform.tfstate`); `use_lockfile`
stops two applies at once. R2 keeps no object versions, so save `terraform state pull` (outside
the repo) before each apply. State holds secrets (the origin secret, database and Redis
passwords): never copy it into the repository.

## Staging on Railway (`MOD-00-OPS-02`)

Staging is the only hosted environment before production. There is **no hosted dev environment**
(Recommendation, GAP-MOD00-42 (i)): local development runs on `docker-compose.yml`, so a second
hosted copy would cost money and add a set of secrets without testing anything staging does not.

### Why Terraform for Railway

`terraform-community-providers/railway` is the only Railway provider. It is maintained (releases
from 2024 to 0.6.3 in October 2026) and pinned exactly like the other providers, with hashes in
the committed lock file. It creates the project, the two services in EU West, the API's custom
domain and the plain variables, so the Cloudflare record takes Railway's CNAME target and the
`R2_*` variables take the bucket outputs directly: no value is copied by hand from one console to
another. Build and deploy settings stay in `railway/*.json` (one source; the services only point
at them). Two limits: the provider is community-maintained, and it cannot mark a variable sealed,
so **secrets never go through Terraform** and are added by hand as sealed variables (below). If the
provider stops working, delete `module.railway` from state and keep the JSON files with the same
settings by hand (GAP-MOD00-42 (a)).

### Health check: turned off

The origin lock refuses every request without `X-Origin-Secret` and `CF-Connecting-IP`, and no
path is exempt (GAP-MOD00-37 (e)). Railway's health check calls the container directly from
Railway's network and takes only a path, so it cannot go through Cloudflare: it would get 404 and
fail every deploy. `api.json` therefore sets no `healthcheckPath`. Readiness is checked through
Cloudflare instead: `pnpm smoke:staging` after each deploy (by hand now, by CD in
`MOD-00-OPS-03`) and the uptime monitor of `MOD-00-OPS-06`. The cost: Railway switches traffic
to a new deploy once the container starts, not once `/ready` answers; a failed smoke check means
redeploying the previous deployment.

### Variables, staging

Names only, from `.env.example`. **TF** = set by Terraform as a plain variable. **Sealed** = added
by the owner in the Railway dashboard (service, Variables, New variable, then the variable's menu,
Seal); a sealed value can never be read back, not by the dashboard, the API or Terraform.

| Name                                                          | api | worker | How    | Value comes from                                                                                  |
| ------------------------------------------------------------- | --- | ------ | ------ | ------------------------------------------------------------------------------------------------- |
| `APP_ENV`                                                     | yes | yes    | TF     | `staging`                                                                                         |
| `LOG_LEVEL`                                                   | yes | yes    | TF     | `info`                                                                                            |
| `API_PORT`                                                    | yes |        | TF     | `4000`; both Railway domains route to it                                                          |
| `APP_VERSION`                                                 | yes | yes    | CD     | Set by the deploy (`MOD-00-OPS-03`); default `0.1.0` until then                                   |
| `CORS_ALLOWED_ORIGINS`                                        | yes |        | TF     | `cors_allowed_origins`: the staging Pages origins, once `MOD-00-OPS-04` exists (owner input)      |
| `R2_ACCOUNT_ID`                                               | yes | yes    | TF     | `TF_VAR_cloudflare_account_id`                                                                    |
| `R2_ENDPOINT`                                                 | yes | yes    | TF     | `module.r2.s3_endpoint`: the EU jurisdiction endpoint (GAP-MOD00-38 (e))                          |
| `R2_BUCKET_QUARANTINE`, `_ORIGINALS`, `_VARIANTS`, `_EXPORTS` | yes |        | TF     | `module.r2.bucket_names` (`staging-` prefix)                                                      |
| `R2_BUCKET_BACKUPS`                                           | yes | yes    | TF     | `module.r2.bucket_names`                                                                          |
| `BACKUP_ENCRYPTION`                                           |     | yes    | TF     | `keypair` (1MM-ADR-0082)                                                                          |
| `BACKUP_PUBLIC_KEY`                                           |     | yes    | TF     | `backup_public_key`: public half of `pnpm --filter @1minitman/worker backup:keygen` (owner input) |
| `DATABASE_URL`                                                | yes |        | Sealed | Neon direct host (`neon_host`), login in `app_api`                                                |
| `ADMIN_DATABASE_URL`                                          | yes |        | Sealed | Neon direct host, login in `app_admin_api` with BYPASSRLS                                         |
| `REDIS_URL`                                                   | yes |        | Sealed | `rediss://default:<password>@<redis_endpoint>:<redis_port>`; password from the Upstash console    |
| `ORIGIN_SHARED_SECRET`                                        | yes |        | Sealed | `openssl rand -hex 32`; the same value goes in `TF_VAR_origin_secrets` for `envs/edge`            |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`                    | yes |        | Sealed | R2 token, Object Read & Write on the four staging media and exports buckets                       |
| `SENTRY_DSN_API`                                              | yes |        | Sealed | Sentry project of the API (optional; empty turns Sentry off)                                      |
| `WORKER_DATABASE_URL`                                         |     | yes    | Sealed | Neon direct host, login in `app_worker` with BYPASSRLS                                            |
| `QUEUE_DATABASE_URL`                                          |     | yes    | Sealed | Neon direct host (never the pooler), login in `app_queue`                                         |
| `BACKUP_DATABASE_URL`                                         |     | yes    | Sealed | Neon direct host, login in `app_backup` with BYPASSRLS                                            |
| `R2_BACKUPS_ACCESS_KEY_ID`, `R2_BACKUPS_SECRET_ACCESS_KEY`    |     | yes    | Sealed | R2 token, Object Read & Write on `staging-backups` only                                           |
| `SENTRY_DSN_WORKER`                                           |     | yes    | Sealed | Sentry project of the worker (optional)                                                           |

Not set on Railway: `DATABASE_MIGRATION_URL` (the Neon owner's direct URL: a GitHub `staging`
secret for `MOD-00-OPS-03`, and the owner's shell for the bootstrap), `PG_DUMP_PATH` (the worker
image puts `pg_dump` 16 on `PATH`), `SENTRY_TRACES_SAMPLE_RATE` (default 0.1; set 1 for a while to
prove a trace), `BACKUP_PRIVATE_KEY` (never on a host; the worker refuses to start with it), every
`AWS_*` name (no AWS before production, 1MM-ADR-0083), and the settings of features not built yet.
All database URLs use the direct host (Recommendation, GAP-MOD00-42 (f)): staging traffic is
small, and the pooler can wait until connections run short.

### One-time bootstrap (owner)

1. Generate and keep in the password manager: `ORIGIN_SHARED_SECRET` (`openssl rand -hex 32`),
   the staging backup key pair (`pnpm --filter @1minitman/worker backup:keygen`; only the public
   key goes on a host), and two R2 tokens (media and exports buckets; backups bucket).
2. `terraform apply` in `envs/staging` (adds `RAILWAY_TOKEN` to the credentials above), then in
   `envs/edge` with `origin_hosts = { staging = "<api host>" }` and `TF_VAR_origin_secrets`.
3. Extensions and roles: `DATABASE_MIGRATION_URL=<Neon owner direct URL> pnpm db:migrate`, then
   `pnpm db:roles`. Migration 0001 creates PostGIS, citext and pgcrypto
   (`CREATE EXTENSION IF NOT EXISTS`); Neon allows all three for its owner role, so no separate
   step is needed.
4. Logins, as the Neon owner, one generated password each (`openssl rand -hex 24`), in the shape of
   `packages/db/roles/local-logins.sql`:
   `CREATE ROLE <login> LOGIN PASSWORD '<generated>' [BYPASSRLS] IN ROLE <group>;` for `app_api`,
   `app_admin_api` (BYPASSRLS), `app_worker` (BYPASSRLS), `app_queue` and `app_backup`
   (BYPASSRLS). If Neon refuses BYPASSRLS, stop and record it in GAP-MOD00-42 (g).
5. Add the sealed variables of the table to each service.
6. First deploy, until `MOD-00-OPS-03` deploys from CI: `railway up --service api` and
   `--service worker` from a clean checkout of `develop`. No repository is connected to the
   services, so nothing deploys without the gated migration step.
7. Run the smoke check.

### Smoke check

`pnpm smoke:staging` (`apps/api/src/cli/staging-smoke.ts`) checks that `/ready` is 200 through
Cloudflare even when the caller sends its own `X-Origin-Secret`; that `/ready`, `/health` and a
request with forged Cloudflare headers get the origin lock's 404 at the api service's own Railway
address (Terraform output `api_origin_url`; that domain exists only for this check); and the three
presign refusals on staging R2 (another type, another size, an expired URL), after one accepted
upload that shows the token works. It deletes its objects under `smoke/` in quarantine. Inputs
from the shell only: `STAGING_API_URL`, `STAGING_ORIGIN_URL`, `R2_ACCOUNT_ID`, `R2_ENDPOINT`,
`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_QUARANTINE`. It exits 1 when a check fails.
Agents never run it: it calls hosted services.

The local equivalents (PostgreSQL 16 + PostGIS, Redis) are in `docker-compose.yml` at the repo root.
