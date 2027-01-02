# Infrastructure

Hosting decisions are fixed (OD-06, OD-11): Cloudflare free plan at the edge, Railway for the API and
worker (EU West), Neon PostgreSQL + PostGIS and Upstash Redis (Frankfurt), Cloudflare R2 for media.

| Path                        | What it is                                                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `docker/service.Dockerfile` | Image for the API and the worker (`--build-arg SERVICE=api` or `worker`); the worker image adds the PostgreSQL 16 client |

## Owner setup checklist

Everything the owner does once, in order, to bring staging up. Names only; no value is ever
written into the repository. Agents and CI do none of it. Each step points to the section with
the detail.

**1. Accounts** (each on its free plan unless noted)

- [ ] Cloudflare: the zone (`zone_name`) on the Free plan, R2 enabled, and a Zero Trust
      organisation on the **Free** plan ("Cloudflare Pages and staging protection").
- [ ] Neon (note the organisation id if the account belongs to one: `neon_org_id`).
- [ ] Upstash (note the account e-mail: `UPSTASH_EMAIL`).
- [ ] Railway (note the workspace id if the token reaches several: `railway_workspace_id`).
- [ ] Sentry, optional (`SENTRY_DSN_API`, `SENTRY_DSN_WORKER`).

**2. Values to generate** (password manager)

- [ ] `ORIGIN_SHARED_SECRET`: `openssl rand -hex 32`.
- [ ] Member token key pair (`JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`): `openssl genpkey -algorithm ed25519`
      and `openssl pkey -pubout`; one pair per environment. The API does not start without it.
- [ ] Staging backup key pair: `pnpm --filter @1minitman/worker backup:keygen`; the public half
      becomes `backup_public_key`, the private half never leaves the password manager.
- [ ] Five login passwords (`openssl rand -hex 24`), for the logins of bootstrap step 4.

**3. Tokens needed before Terraform** (password manager; where each is set)

| Token                                                                                                                                                                                                                                                                                                                                                                                                 | Set as                                       | Where                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------ |
| Cloudflare, Terraform's: Zone Read, DNS Edit, Zone Settings Edit, Zone WAF Edit, Transform Rules Edit, Workers R2 Storage Edit, Cloudflare Pages Edit, Access: Apps and Policies Edit, Access: Service Tokens Edit, Workers Scripts Edit, Workers Routes Edit, Email Routing Rules Edit, Email Routing Addresses Edit (all zones used; the two Email Routing ones only for the staff mailbox, P-0342) | `CLOUDFLARE_API_TOKEN`                       | Owner's shell only             |
| Cloudflare, CI's: Account, Cloudflare Pages, Edit and nothing else                                                                                                                                                                                                                                                                                                                                    | `CLOUDFLARE_PAGES_API_TOKEN`                 | GitHub `staging` and `preview` |
| R2 state bucket token, Object Read & Write on that bucket only ("Terraform state")                                                                                                                                                                                                                                                                                                                    | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Owner's shell only             |
| Neon API key                                                                                                                                                                                                                                                                                                                                                                                          | `NEON_API_KEY`                               | Owner's shell only             |
| Upstash management API key                                                                                                                                                                                                                                                                                                                                                                            | `UPSTASH_EMAIL`, `UPSTASH_API_KEY`           | Owner's shell only             |
| Railway account or workspace token                                                                                                                                                                                                                                                                                                                                                                    | `RAILWAY_TOKEN`                              | Owner's shell only             |

**4. GitHub environments, before any secret goes in** (Settings, Environments)

- [ ] `staging`: Deployment branches and tags, **Selected branches**, `develop` only. Without
      this rule a job on any branch of this repository can enter `staging` and read its secrets.
- [ ] `staging`: delete the secrets CI never reads: `CLOUDFLARE_API_TOKEN`, `NEON_API_KEY`,
      `RAILWAY_TOKEN`, `UPSTASH_API_KEY`, `SENTRY_AUTH_TOKEN` (Terraform's credentials live in
      the password manager, step 3). Keep `CLOUDFLARE_ACCOUNT_ID`.
- [ ] `preview`: create it with no branch rule and no reviewers (pull request branches have any
      name). It holds only the Pages upload token and the staging API address.
- [ ] `production`: not yet. It is created with required reviewers and the `production` branch
      only, before `PRODUCTION_DEPLOY_ENABLED` is ever set ("Production", step 7).

**5. Terraform state** ("Terraform state"): create the private EU state bucket and its token,
then in `envs/staging` and `envs/edge` copy `backend.hcl.example` to `backend.hcl` and fill it.

**6. Terraform, `envs/staging` first** (from `infra/terraform/envs/staging`)

- [ ] `cp terraform.tfvars.example terraform.tfvars`; set `zone_name`, `api_hostname`,
      `backup_public_key`, `access_allowed_emails` (or `access_allowed_email_domains`) and,
      optionally, `pages_hosts`, `neon_org_id`, `railway_workspace_id`.
- [ ] Export the step 3 shell names and `TF_VAR_cloudflare_account_id`.
- [ ] `terraform init -backend-config=backend.hcl`, `terraform plan` (read it), `terraform apply`.
      Then `terraform output` gives `neon_host`, `redis_endpoint`, `redis_port`, `r2_endpoint`,
      `r2_buckets`, `api_origin_url` and `pages_origins` for the steps below.

**7. Terraform, `envs/edge`** (from `infra/terraform/envs/edge`)

- [ ] `terraform.tfvars`: `zone_name` and `origin_hosts = { staging = "<api_hostname>" }`, the
      same host as step 6.
- [ ] `export TF_VAR_origin_secrets='{ staging = "<ORIGIN_SHARED_SECRET>" }'`, then `init`,
      `plan`, `apply`. A Pages host in another zone needs that zone's own `envs/edge` apply.

**8. Tokens that need the resources** (password manager)

- [ ] R2 media token: Object Read & Write on the staging media and exports buckets.
- [ ] R2 backups token: Object Read & Write on `staging-backups` only.
- [ ] Railway project token for the staging environment (project, Settings, Tokens).

**9. Database bootstrap** ("One-time bootstrap (owner)", steps 3 and 4): `export APP_ENV=staging
DATABASE_MIGRATION_URL=<Neon owner direct URL>`, `pnpm db:migrate`, `pnpm db:roles`, the
`app_environment` row (`'staging'`, read back), then the five logins.

**10. Railway sealed variables**: every **Sealed** row of "Variables, staging", on each service.

**11. GitHub `staging` environment**

| Kind     | Name                                                                                                                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Secret   | `DATABASE_MIGRATION_URL`, `RAILWAY_PROJECT_TOKEN`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_PAGES_API_TOKEN`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` |
| Variable | `STAGING_API_URL`, `STAGING_ORIGIN_URL`, `R2_ENDPOINT`, `R2_BUCKET_QUARANTINE`, `VITE_API_URL`, `PUBLIC_API_URL`, `PUBLIC_SITE_URL`                                                                    |

**12. GitHub `preview` environment**: secrets `CLOUDFLARE_PAGES_API_TOKEN`,
`CLOUDFLARE_ACCOUNT_ID`; variable `VITE_API_URL`.

**13. First deploy by hand, optional**: from a clean checkout of `develop`,
`railway up --service api` and `--service worker`, then `pnpm smoke:staging` ("Smoke check").

**14. The switch, last**: repository variable `STAGING_DEPLOY_ENABLED` = `true` ("Deploy
switches"). The next merge into `develop` migrates, deploys, runs the smoke check and uploads
the Pages apps; pull requests get previews. Then add the CI job `terraform` to the required
checks of `develop` (repository setting).

**15. Messaging vendors** ("Messaging vendors"): Resend domain and keys, Termii sender and
keys, Expo push credentials; then one test e-mail and one test SMS.

## Terraform (`MOD-00-OPS-01`)

`terraform/` describes the Cloudflare, Neon and Upstash resources [TR §4.3]. There is no AWS
resource: the KMS key and the Rekognition role are created only at production go-live
(`MOD-19-OPS-01`, Rekognition with Black Badge), per 1MM-ADR-0083.

| Path                                | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `terraform/modules/r2_buckets`      | The seven private buckets (EU jurisdiction) with a name prefix; `exports` 7 days, `backups` `daily/` 30 days, `monthly/` 365; `i18n-snapshots` no lifecycle rule (TRX-189); `invoice-documents` no expiry, abort-multipart only (P-0515); `media-quarantine`'s one CORS rule (P-1480): `PUT` only, headers `content-type` and `if-none-match`, nothing exposed, from the admin console's origins, on in staging, off in production until `quarantine_upload_origins` is set |
| `terraform/modules/neon_project`    | One Neon project, PostgreSQL 16, aws-eu-central-1. Extensions come from migration 0001, roles from `pnpm db:roles`                                                                                                                                                                                                                                                                                                                                                          |
| `terraform/modules/upstash_redis`   | One Upstash Redis database, primary region eu-central-1, TLS                                                                                                                                                                                                                                                                                                                                                                                                                |
| `terraform/modules/cloudflare_edge` | Zone-wide: zone settings, WAF custom rules (none yet), the rules that set `X-Origin-Secret` and the edge's `X-Edge-Country` per API host, the visitor location headers (off), the staff mailbox (off)                                                                                                                                                                                                                                                                       |
| `terraform/envs/edge`               | Root applied once per zone (Cloudflare keeps one entry-point ruleset per phase per zone)                                                                                                                                                                                                                                                                                                                                                                                    |
| `terraform/modules/railway_app`     | Railway project, `api` and `worker` services (EU West), the API's custom and origin-check domains, plain variables (OPS-02)                                                                                                                                                                                                                                                                                                                                                 |
| `terraform/modules/pages_projects`  | Cloudflare Pages Direct Upload projects, optional custom host per project with its proxied record (OPS-04)                                                                                                                                                                                                                                                                                                                                                                  |
| `terraform/modules/access_app`      | One Cloudflare Access application and its allow-list policy (one-time PIN sign-in), for non-public hosts (OPS-04)                                                                                                                                                                                                                                                                                                                                                           |
| `terraform/envs/staging`            | Root for staging: buckets, Neon, Upstash, Railway, the API record, Pages, Access                                                                                                                                                                                                                                                                                                                                                                                            |
| `terraform/envs/production`         | Root for production, applied by the owner only: as staging without Access or test tools; KMS-wrapped backups, Pages live from `production` ("Production")                                                                                                                                                                                                                                                                                                                   |

IP Access Rules belong to MOD-17 (`ip_rules.sync`). Open choices and owner inputs are
GAP-MOD00-41 (and, for Pages and Access, GAP-MOD00-44) in the MOD-00 plan.

Providers are pinned exactly in each root's `versions.tf`, and each root commits its
`.terraform.lock.hcl` (hashes for linux_amd64, darwin_arm64, darwin_amd64). CI (job `terraform`)
runs `fmt -check`, `init -backend=false -lockfile=readonly` and `validate`; it never plans or
applies and holds no credentials.

### Credentials

Only from the environment, never in a file:

| Name                                         | Used by                       | Source (password manager, exported in the owner's shell)                                        |
| -------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`                       | Cloudflare provider           | Terraform's Cloudflare token (permissions in the checklist)                                     |
| `TF_VAR_cloudflare_account_id`               | `envs/staging`                | The Cloudflare account id                                                                       |
| `NEON_API_KEY`                               | Neon provider                 | A Neon API key                                                                                  |
| `RAILWAY_TOKEN`                              | Railway provider              | A Railway account or workspace token (not CI's project token)                                   |
| `UPSTASH_EMAIL`, `UPSTASH_API_KEY`           | Upstash provider              | The Upstash account e-mail and a management API key                                             |
| `TF_VAR_origin_secrets`                      | `envs/edge`                   | `{ staging = "<ORIGIN_SHARED_SECRET>" }`, the value Railway holds                               |
| `TF_VAR_admin_edge_secret`                   | `envs/staging`                | `ADMIN_EDGE_SECRET`, the value Railway holds                                                    |
| `TF_VAR_origin_shared_secret`                | `envs/staging`                | `ORIGIN_SHARED_SECRET`, the value Railway holds (admin edge Worker, website maintenance Worker) |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | S3 backend (the state bucket) | An R2 API token limited to the state bucket                                                     |

CI never reads these: Terraform runs only in the owner's shell. GitHub cannot give a secret's
value back, so a copy in a GitHub environment is no source for that shell, and any job that
enters the environment could read it. Keep them out of GitHub (checklist step 4).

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

The resources that hold data (the Neon project, the Upstash database, the six R2 buckets) carry
`prevent_destroy`: a plan that would delete one fails. To retire one on purpose, remove that
`lifecycle` block in a reviewed pull request first.

The R2 lifecycle rules in `modules/r2_buckets` carry an `ignore_changes` on the transition slot
each rule does not use, by rule position (a provider defect leaves `condition = {}` there in
every plan otherwise). Changing the rules (adding, removing, reordering, or giving a rule another
transition) means revisiting that list; `tests/r2_lifecycle_order` in `envs/staging` fails until
the two agree.

Each root has its own key (`edge/terraform.tfstate`, `staging/terraform.tfstate`,
`production/terraform.tfstate`, the last in its own bucket: "Production"); `use_lockfile`
stops two applies at once. R2 keeps no object versions, so save `terraform state pull` (outside
the repo) before each apply. State holds secrets (the origin secret, database and Redis
passwords): never copy it into the repository.

### Terraform in Actions (`MOD-00-OPS-followup-terraform-actions`)

The owner chose this on 11 Dec 2026. `.github/workflows/infra.yml` plans and applies the
`staging` and `edge` roots from GitHub Actions; production stays a manual apply. On a push to
`develop` that touches their Terraform, or by hand (Actions, Infra, Run workflow, on
`develop`), each root runs:

1. **plan**, in environment `infra-<root>-plan`. Terraform's output is not printed, because the
   logs of this public repository are public. The run page lists only the resource addresses
   and actions. The saved plan is encrypted with `TF_PLAN_KEY` before it leaves the job.
2. **apply**, in environment `infra-<root>`, only when the plan has changes. The job waits for
   the owner's approval. It applies exactly the plan made in that run, after checking its digest,
   and Terraform refuses it if anything changed in between.

Pull requests never run with these credentials: ci.yml's `terraform` job checks them without
any. The plan job runs merged `develop` code with full credentials, so the code-owner review of
`/infra/` and `/.github/` changes on pull requests is the gate.

One-time setup (owner; repository settings and secrets):

1. Settings, Environments: create `infra-staging-plan`, `infra-staging`, `infra-edge-plan`
   and `infra-edge`. For each, Deployment branches and tags, **Selected branches**, `develop`
   only. For `infra-staging` and `infra-edge` also: Required reviewers, yourself, and
   "Prevent self-review" off (you approve your own runs).
2. Generate one plan key and keep it in the password manager: `openssl rand -hex 32`.
3. Set the secrets on each environment of a root, the `-plan` one and the other alike, with
   `gh secret set <NAME> --env <environment>` (it prompts for the value; nothing goes in shell
   history):
   - both roots: `TF_BACKEND_HCL` (the root's filled-in `backend.hcl`, from a file:
     `gh secret set TF_BACKEND_HCL --env <environment> < backend.hcl`), `TF_VARS` (the root's
     `terraform.tfvars`, the same way), `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (the
     state bucket token), `CLOUDFLARE_API_TOKEN`, `TF_PLAN_KEY`;
   - `staging` only: `NEON_API_KEY`, `UPSTASH_EMAIL`, `UPSTASH_API_KEY`, `RAILWAY_TOKEN`,
     `TF_VAR_admin_edge_secret`, `TF_VAR_origin_shared_secret`;
   - `edge` only: `TF_VAR_origin_secrets` (the map, as Terraform's HCL or JSON).
     A secret left unset is not passed to Terraform at all, so a variable with a default keeps it.
4. Settings, Variables: set the repository variable `INFRA_ACTIONS` to `on`. Until then the
   workflow's jobs are skipped.
5. Run it once by hand for each root (Actions, Infra, Run workflow) and read the plan summary
   before approving the apply.

These environments are separate from `staging`, which deploys the apps and holds no Terraform
credential (the checklist above keeps them out of it). R2 keeps no object versions: before
approving a change to a resource that holds data, save `terraform state pull` outside the
repository from your own shell, as for a manual apply.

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
another. Build and deploy settings are set by Terraform too: Railway refuses Config as Code
(`railway.json`) on new services (deprecated; files stop being read on 2027-01-01), so the module
sets the Dockerfile path (`dockerfile_path`) and the restart policy on each service, and the build
argument `SERVICE` as a service variable. The variable `RAILWAY_DOCKERFILE_PATH` is not enough: a
`railway up` ignored it and looked for `./Dockerfile` until the service's own path was set
(GAP-MOD00-45 (b)). Two limits: the provider is community-maintained, and it cannot mark a variable sealed,
so **secrets never go through Terraform** and are added by hand as sealed variables (below). If the
provider stops working, delete `module.railway` from state and keep the same
settings by hand (GAP-MOD00-42 (a)).

### Health check: turned off

The origin lock refuses every request without `X-Origin-Secret` and `CF-Connecting-IP`, and no
path is exempt (GAP-MOD00-37 (e)). Railway's health check calls the container directly from
Railway's network and takes only a path, so it cannot go through Cloudflare: it would get 404 and
fail every deploy. The `api` service therefore has no health check path. Readiness is checked through
Cloudflare instead: `pnpm smoke:staging` after each deploy (run by CD, below)
and the uptime monitor of `MOD-00-OPS-06`. The cost: Railway switches traffic
to a new deploy once the container starts, not once `/ready` answers; a failed smoke check means
redeploying the previous deployment.

### Variables, staging

Names only, from `.env.example`. **TF** = set by Terraform as a plain variable. **Sealed** = added
by the owner in the Railway dashboard (service, Variables, New variable, then the variable's menu,
Seal); a sealed value can never be read back, not by the dashboard, the API or Terraform. **Var** = a plain
variable (not a secret) added by the owner in the Railway dashboard.

| Name                                                          | api | worker | How    | Value comes from                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------- | --- | ------ | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`                                                     | yes | yes    | TF     | `staging`                                                                                                                                                                                                                                                                                |
| `LOG_LEVEL`                                                   | yes | yes    | TF     | `info`                                                                                                                                                                                                                                                                                   |
| `API_PORT`                                                    | yes |        | TF     | `4000`; both Railway domains route to it                                                                                                                                                                                                                                                 |
| `APP_VERSION`                                                 | yes | yes    | CD     | The deployed commit, set by CD before each `railway up`                                                                                                                                                                                                                                  |
| `CORS_ALLOWED_ORIGINS`                                        | yes |        | TF     | The staging Pages origins from `module.pages`, plus any extra in `cors_allowed_origins`                                                                                                                                                                                                  |
| `TRUST_EDGE_CITY_HEADER`                                      | yes |        | Unset  | Not set, so `false` (TRX-182): the API records no city from `cf-ipcity` until the owner has checked the zone writes it over (GAP-MOD03-90); `false` in every environment                                                                                                                 |
| `R2_ACCOUNT_ID`                                               | yes | yes    | TF     | `TF_VAR_cloudflare_account_id`                                                                                                                                                                                                                                                           |
| `R2_ENDPOINT`                                                 | yes | yes    | TF     | `module.r2.s3_endpoint`: the EU jurisdiction endpoint (GAP-MOD00-38 (e))                                                                                                                                                                                                                 |
| `R2_BUCKET_QUARANTINE`, `_ORIGINALS`, `_VARIANTS`, `_EXPORTS` | yes | yes    | TF     | `module.r2.bucket_names` (`staging-` prefix)                                                                                                                                                                                                                                             |
| `R2_BUCKET_BACKUPS`                                           | yes | yes    | TF     | `module.r2.bucket_names`                                                                                                                                                                                                                                                                 |
| `R2_BUCKET_INVOICES`                                          | yes | yes    | TF     | `module.r2.bucket_names` invoices (`staging-invoice-documents`, P-0515); the worker writes receipt PDFs (P-0526), the API signs their links (P-0510)                                                                                                                                     |
| `R2_BUCKET_I18N_SNAPSHOTS`                                    | yes | yes    | TF     | `module.r2.bucket_names` i18n_snapshots (`staging-i18n-snapshots`, GAP-MOD02-17); translation snapshots: the API writes them, the worker checks them, with the media token (P-1169)                                                                                                      |
| `BACKUP_ENCRYPTION`                                           |     | yes    | TF     | `keypair` (1MM-ADR-0082)                                                                                                                                                                                                                                                                 |
| `BACKUP_PUBLIC_KEY`                                           |     | yes    | TF     | `backup_public_key`: public half of `pnpm --filter @1minitman/worker backup:keygen` (owner input)                                                                                                                                                                                        |
| `DATABASE_URL`                                                | yes |        | Sealed | Neon direct host (`neon_host`), login in `app_api`                                                                                                                                                                                                                                       |
| `ADMIN_DATABASE_URL`                                          | yes |        | Sealed | Neon direct host, login in `app_admin_api` with BYPASSRLS                                                                                                                                                                                                                                |
| `REDIS_URL`                                                   | yes | yes    | Sealed | `rediss://default:<password>@<redis_endpoint>:<redis_port>`; password from the Upstash console; the same value on both                                                                                                                                                                   |
| `ORIGIN_SHARED_SECRET`                                        | yes |        | Sealed | `openssl rand -hex 32`; the same value goes in `TF_VAR_origin_secrets` for `envs/edge` and `TF_VAR_origin_shared_secret` for `envs/staging` (admin edge Worker, website maintenance Worker)                                                                                              |
| `ADMIN_EDGE_SECRET`                                           | yes |        | Sealed | `openssl rand -hex 32`; the same value goes in `TF_VAR_admin_edge_secret` for `envs/staging` (admin edge Worker, MOD-01-API-01)                                                                                                                                                          |
| `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`                           | yes |        | Sealed | Ed25519 PEM pair, one line each with `\n` (`.env.example`); required, the API refuses to start without it (MOD-03-API-02)                                                                                                                                                                |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`                    | yes | yes    | Sealed | R2 token, Object Read & Write on the four staging media and exports buckets, the invoice documents bucket and the translation snapshots bucket; the same value on both (P-0527, P-1169)                                                                                                  |
| `SENTRY_DSN_API`                                              | yes |        | Sealed | Sentry project of the API (optional; empty turns Sentry off)                                                                                                                                                                                                                             |
| `WORKER_DATABASE_URL`                                         |     | yes    | Sealed | Neon direct host, login in `app_worker` with BYPASSRLS                                                                                                                                                                                                                                   |
| `QUEUE_DATABASE_URL`                                          |     | yes    | Sealed | Neon direct host (never the pooler), login in `app_queue`                                                                                                                                                                                                                                |
| `BACKUP_DATABASE_URL`                                         |     | yes    | Sealed | Neon direct host, login in `app_backup` with BYPASSRLS                                                                                                                                                                                                                                   |
| `R2_BACKUPS_ACCESS_KEY_ID`, `R2_BACKUPS_SECRET_ACCESS_KEY`    |     | yes    | Sealed | R2 token, Object Read & Write on `staging-backups` only                                                                                                                                                                                                                                  |
| `SENTRY_DSN_WORKER`                                           |     | yes    | Sealed | Sentry project of the worker (optional)                                                                                                                                                                                                                                                  |
| `EMAIL_FROM`, `TERMII_SENDER_ID`, `TERMII_BASE_URL`           | yes | yes    | TF     | `email_from`, `termii_sender_id`, `termii_base_url` in `terraform.tfvars` ("Messaging vendors")                                                                                                                                                                                          |
| `RESEND_API_KEY`                                              | yes | yes    | Sealed | Resend, API Keys: a key with **Sending access** on the staging domain only; the same key on both services                                                                                                                                                                                |
| `ADMIN_CONSOLE_ORIGIN`, `PUBLIC_SITE_URL`                     | yes | yes    | TF     | The first origin of the `admin` and `site` Pages projects (`module.pages`): e-mail links (GAP-MOD11-14); on the API, passkeys, bootstrap links and template previews (P-1169)                                                                                                            |
| `FIELD_ENCRYPTION_KEY`                                        | yes | yes    | Sealed | `openssl rand -base64 32`; the **same value** on both: the worker opens what the API seals (1MM-ADR-0083)                                                                                                                                                                                |
| `RESEND_WEBHOOK_SECRET`                                       | yes |        | Sealed | Resend, Webhooks, the staging endpoint, Signing secret (`whsec_…`)                                                                                                                                                                                                                       |
| `TERMII_API_KEY`                                              | yes | yes    | Sealed | Termii dashboard, Settings, API: the API key; the same value on both services                                                                                                                                                                                                            |
| `TERMII_SECRET_KEY`                                           | yes |        | Sealed | Termii dashboard, Settings, API: the Secret Key (webhook signatures)                                                                                                                                                                                                                     |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`                     | yes | yes    | Sealed | Twilio console, Account Info; the worker's one-time-code fallback (GAP-MOD02-33, TRX-158)                                                                                                                                                                                                |
| `TWILIO_MESSAGING_SERVICE_SID`, `TWILIO_FROM_NUMBER`          | yes | yes    | Sealed | Twilio, Messaging Services (`MG…`, preferred; production accepts only this) or a number                                                                                                                                                                                                  |
| `ALERTS_EMAIL_TO`, `ALERTS_EMAIL_FROM`                        |     | yes    | Unset  | Owner item (P-1087): the on-call alias, and a sender on the Resend domain (else `EMAIL_FROM`); unset, alerts by e-mail are off and the worker warns at startup                                                                                                                           |
| `ALERTS_CHAT_WEBHOOK_URL`                                     |     | yes    | Unset  | Owner item (P-1087): the team chat's incoming webhook (a secret: Sealed once set); unset, alerts by chat are off and the worker warns at startup                                                                                                                                         |
| `PUBLIC_API_URL`                                              | yes | yes    | TF     | `https://<api_hostname>`, the API's public origin at the edge: the Twilio SMS webhook check (P-0586) and the `List-Unsubscribe` link of marketing mail (P-0612); P-1169                                                                                                                  |
| `CMS_BUILD_TOKEN`                                             | yes |        | Sealed | `openssl rand -hex 32`; the same value goes in the website build's env: the content export (MOD-15-API-07)                                                                                                                                                                               |
| `CMS_PREVIEW_SECRET`                                          | yes |        | Sealed | `openssl rand -hex 32`; signs CMS preview links, and the API alone holds it (MOD-15-API-07)                                                                                                                                                                                              |
| `REDIRECT_EVENTS_SECRET`                                      | yes |        | Sealed | `openssl rand -hex 32`; only the API reads it today (MOD-15-API-10, `POST /public/v1/redirect-events`; unset: 503). The `/get` and QR edge counter that would send counts is not built (GAP-MOD15-40); once it is, the site's Pages project (`1minitman-<env>-site`) gets the same value |
| `PUBLIC_FORM_TOKEN_KEY`                                       | yes |        | Sealed | `openssl rand -base64 32`; signs website form tokens (MOD-14-API-05)                                                                                                                                                                                                                     |
| `TRIAL_IDENTITY_KEY`                                          | yes | yes    | Sealed | `openssl rand -hex 32`; the keyed trial identity (P-0513); the same value on both services                                                                                                                                                                                               |
| `GOOGLE_OAUTH_WEB_CLIENT_ID`                                  | yes |        | Var    | Google Cloud console, Credentials: the web OAuth client ID (Google sign-in)                                                                                                                                                                                                              |
| `GOOGLE_OAUTH_IOS_CLIENT_ID`                                  | yes |        | Var    | Google Cloud console, Credentials: the iOS OAuth client ID                                                                                                                                                                                                                               |
| `GOOGLE_OAUTH_ANDROID_CLIENT_ID`                              | yes |        | Var    | Google Cloud console, Credentials: the Android OAuth client ID                                                                                                                                                                                                                           |
| `APPLE_SERVICES_ID`, `APPLE_APP_BUNDLE_ID`                    | yes |        | Var    | Apple Developer, Identifiers: the Services ID (website) and the app's bundle id (iOS); Apple sign-in                                                                                                                                                                                     |
| `REVENUECAT_WEBHOOK_AUTH`                                     | yes |        | Sealed | Owner item (GAP-MOD10-25): the Authorization value set on the RevenueCat webhook                                                                                                                                                                                                         |
| `REVENUECAT_SECRET_API_KEY`                                   |     | yes    | Sealed | Owner item (GAP-MOD10-25): RevenueCat, API keys, a secret key; store billing sync                                                                                                                                                                                                        |
| `FLUTTERWAVE_SECRET_KEY`                                      | yes | yes    | Sealed | Owner item (GAP-MOD10-25): Flutterwave dashboard, API keys; the same value on both services                                                                                                                                                                                              |
| `FLUTTERWAVE_WEBHOOK_HASH`                                    | yes |        | Sealed | Owner item (GAP-MOD10-25): Flutterwave, Webhooks, the secret hash                                                                                                                                                                                                                        |
| `BILLING_WEB_URL`                                             | yes |        | Var    | Owner item (GAP-MOD10-25): where web checkout sends the member back                                                                                                                                                                                                                      |
| `R2_EVIDENCE_ACCESS_KEY_ID`, `R2_EVIDENCE_SECRET_ACCESS_KEY`  | yes | yes    | Unset  | Owner item (P-1055): a separate R2 token for evidence, both or neither; unset, the media token signs evidence                                                                                                                                                                            |
| `SITE_BUILD_GITHUB_TOKEN`                                     |     | yes    | Sealed | Fine-grained GitHub token, Actions read and write on this repository only: website publishing (P-1128)                                                                                                                                                                                   |
| `SITE_BUILD_GITHUB_REPOSITORY`                                |     | yes    | Var    | `owner/name` of this repository                                                                                                                                                                                                                                                          |
| `SITE_BUILD_WORKFLOW`, `SITE_BUILD_REF`                       |     | yes    | Var    | `site-publish.yml`, and the branch it is dispatched on                                                                                                                                                                                                                                   |
| `CLOUDFLARE_SITE_TOKEN`                                       |     | yes    | Sealed | Cloudflare token: Pages read and edit, Zone cache purge; never Terraform's `CLOUDFLARE_API_TOKEN`                                                                                                                                                                                        |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_PAGES_PROJECT_SITE`      |     | yes    | Var    | The Cloudflare account id, and the site's Pages project (`1minitman-<environment>-site`)                                                                                                                                                                                                 |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`              |     | yes    | Sealed | `terraform output -raw access_header_check_client_id` and `_client_secret`: the site publish smoke behind Access                                                                                                                                                                         |

Not set on Railway: `DATABASE_MIGRATION_URL` (the Neon owner's direct URL: a GitHub `staging`
secret for `MOD-00-OPS-03`, and the owner's shell for the bootstrap), `PG_DUMP_PATH` (the worker
image puts `pg_dump` 16 on `PATH`), `SENTRY_TRACES_SAMPLE_RATE` (default 0.1; set 1 for a while to
prove a trace), `SIM_SWAP_SIGNAL` (default `off`; `console` logs each check on staging, and
production refuses it: phone sign-in stays off there until a SIM-swap vendor, GAP-MOD03-77),
`BACKUP_PRIVATE_KEY` (never on a host; the worker refuses to start with it), every
`AWS_*` name (no AWS before production, 1MM-ADR-0083), and the settings of features not built yet.
All database URLs use the direct host (Recommendation, GAP-MOD00-42 (f)): staging traffic is
small, and the pooler can wait until connections run short.

Bucket names have no default outside `APP_ENV=local` (P-0532, TRX-317): on staging, and on
production when `envs/production` is written, the API and the worker must each be given
`R2_BUCKET_QUARANTINE`, `R2_BUCKET_ORIGINALS`, `R2_BUCKET_VARIANTS`, `R2_BUCKET_EXPORTS` and
`R2_BUCKET_BACKUPS` (with `R2_BUCKET_INVOICES` for receipts and `R2_BUCKET_I18N_SNAPSHOTS` for the
publish snapshots, both optional), from `module.r2.bucket_names`. The API refuses to start
without one of the five; a worker job that needs one fails and names it.

### Admin edge checks after apply (MOD-01-API-01 acceptance)

The admin edge Worker's secret binding is written to Terraform state, like every other
secret this state holds; the state is the owner's and is never committed. After the apply and a
deploy with `ADMIN_EDGE_SECRET` set on Railway, from a browser or shell outside Cloudflare:

1. `curl -s -o /dev/null -w '%{http_code}' https://<api host>/admin/v1/me` answers `404`: the
   API host itself never serves the admin surface.
2. Through the console origin, the API must see your own address, not a Cloudflare one: sign in
   at the console and compare the IP on your sign-in record (A03) with `curl -s https://ifconfig.me`.
   The request log holds no address by design, so this check runs once `MOD-01-API-04` builds
   sign-in; until then the edge is built but not accepted.
3. The browser sends `__Host-mm_admin` on `/admin/v1` requests from the console.

If check 2 shows a Cloudflare address, the admin edge must not be used: every admin would share
one address (allow-list, alerts, sign-in limit). Report it before any admin goes live.

The Worker sends `X-Origin-Secret` itself (`ORIGIN_SHARED_SECRET`, from
`TF_VAR_origin_shared_secret`): the zone's Transform Rule that adds it to API requests
(`modules/cloudflare_edge`) does not run on the Worker's same-zone subrequest, and without it the
origin lock answers `404` to every admin call (MOD-01-OPS-followup-admin-edge-origin-secret). It
also sends the caller's address as `X-Real-IP` and `CF-Connecting-IP`; on a same-zone subrequest
Cloudflare sets the origin's `CF-Connecting-IP` from `X-Real-IP`, and the API takes the client
address from `CF-Connecting-IP` alone (`originLock`).

The Worker also sends the caller's country as `X-Admin-Edge-Country`, from `request.cf.country`,
which Cloudflare's edge derives itself, after removing any copy the caller sent; with no edge
country it sends none. The admin API reads the country from this header only, never from
`CF-IPCountry`, which Cloudflare does not document overwriting when a client sends its own
(TRX-185, GAP-MOD01-58): a spoofed country could otherwise suppress the `new_country` alert. A
change to `workers/admin-edge/worker.js` reaches staging only with `terraform apply` (the script's
`content` is the file), which waits for the owner.

### Rotating the origin and admin edge secrets

`ORIGIN_SHARED_SECRET` lives in three places that must hold one value: Railway's sealed
`ORIGIN_SHARED_SECRET`, `TF_VAR_origin_secrets` (`envs/edge`, the Transform Rule) and
`TF_VAR_origin_shared_secret` (`envs/staging`, the admin edge and website maintenance Workers). `ADMIN_EDGE_SECRET` lives in
two: Railway's sealed `ADMIN_EDGE_SECRET` and `TF_VAR_admin_edge_secret` (`envs/staging`). To
rotate one, generate the new value (`openssl rand -hex 32`), keep it in the password manager,
then set it everywhere it lives in one sitting: Railway (and redeploy), `terraform apply` in
`envs/edge` and in `envs/staging`. Until all of them agree the origin lock or the admin edge
gate refuses the requests that carry the old value, so expect a short gap; run the admin edge
checks above afterwards.

`ADMIN_EDGE_SECRET` on the admin edge Worker is the exception to `terraform apply`: Terraform does
not see drift in a Worker's `secret_text` binding (a value changed outside Terraform leaves the
plan clean, and the plan does not prove the live value either). Rotate it through Wrangler and
Railway, in this order:

1. `wrangler versions secret put ADMIN_EDGE_SECRET --name <script>` with the new value. This
   makes a new version of the admin edge Worker; it is not live yet. Plain
   `wrangler secret put` did not leave a live version with the new value when this was last
   done (10 Dec 2026), so use the versions commands.
2. `wrangler versions deploy <id>@100% --name <script> -y`, with the version id step 1 printed.
3. Set the same value as `ADMIN_EDGE_SECRET` on the API service in Railway; the change redeploys
   it.
4. Check: `curl -s -o /dev/null -w '%{http_code}' https://<console host>/admin/v1/me` answers
   `401` (no session yet). Any other answer: stop, and compare the two values.
5. Set `TF_VAR_admin_edge_secret` to the new value too, so the next `terraform apply` in
   `envs/staging` writes the same value back rather than the old one.

### Website maintenance edge (MOD-02-WEB-02b): turning it on (owner)

The Worker `infra/workers/site-maintenance/worker.js` gives the website's form pages a real
503 with `Retry-After` and the W39 page while `GET /public/v1/config` says maintenance is on
([WEB W39], GAP-MOD00-56 (c)). Every other page, and every page while maintenance is off, is
served by Pages as before; the banner and the paused submit buttons (MOD-02-WEB-02) already tell
the visitor, and the API refuses the form itself. If the config cannot be read the Worker passes
the page through (fails open). The safety report form is never paused (OD-32).

It is off by default, and the website has no form page yet, so there is nothing to turn on
before one exists. When one does:

1. Token: Terraform's Cloudflare token (table above) needs **Workers Scripts Edit** (account)
   and **Workers Routes Edit** (the site's zone). The admin edge uses the same two.
2. `TF_VAR_origin_shared_secret` set, the value Railway's `ORIGIN_SHARED_SECRET` holds (as for the
   admin edge): the Worker sends it as `X-Origin-Secret` when it reads the config, because the
   zone's Transform Rule does not reach a Worker's same-zone subrequest (P-0280). Without it the
   plan stops with an error; with a wrong value the API refuses the read and the Worker never
   pauses a page.
3. In `envs/staging/terraform.tfvars`: `site_maintenance_edge = true` and the form pages, each
   mapped to the form name the config's `maintenance.exempt_forms` would use, e.g.
   `site_maintenance_paths = { "/contact*" = "contact" }`. A trailing `*` covers the paths below.
   Never list the safety report.
4. `terraform plan` in `envs/staging` must show **only additions**: one
   `cloudflare_workers_script.site_maintenance` and one `cloudflare_workers_route.site_maintenance`
   per path; nothing changed in place and nothing destroyed. If the plan shows any other change,
   stop and report it: do not apply (an apply that removed a hand-made Access policy broke the
   header check on 10 Dec 2026).
5. `terraform apply`, then check with maintenance on (console, A28, or a maintenance window for
   `web`): `curl -sI https://<site host>/contact` shows `HTTP/2 503` and a `retry-after` header;
   `curl -sI https://<site host>/` shows `200`. With maintenance off, the form page shows `200`.
   On staging, Access answers first, so run the checks from a signed-in browser's network panel.

To turn it off: `site_maintenance_edge = false` and apply; the plan removes only the script and
its routes.

### Visitor location headers and the spoof test (owner, P-0340)

DEC-009 takes the caller's location from Cloudflare's headers. Only `CF-IPCountry` reaches the
API today; city, coordinates and time zone need the zone's managed transform "Add visitor
location headers" (GAP-MOD01-32). Before the API trusts any of them, the test below shows whether
Cloudflare overwrites a value a client forges (GAP-MOD01-32; the country alert, GAP-MOD01-58).
Both switches are off by default. Agents never run this test: it reaches the hosted zone.

1. Token: Terraform's Cloudflare token (table above) already holds what both switches need:
   **Transform Rules Edit** (zone, the managed transform) and **Workers Scripts Edit** (account)
   with **Workers Routes Edit** (zone, the echo). `access_header_check_token = true` must already
   be applied in `envs/staging`: the echo sits behind the website host's own Access application.
2. `envs/staging/terraform.tfvars`: `location_echo_edge = true`. `terraform plan` must show
   **only additions**: `cloudflare_workers_script.location_echo` and
   `cloudflare_workers_route.location_echo` (`<site host>/__edge-location`). Anything else: stop
   and report it. Then `terraform apply`.
3. First run, transform off. From `envs/staging`:
   `export CF_ACCESS_CLIENT_ID="$(terraform output -raw access_header_check_client_id)"`,
   `export CF_ACCESS_CLIENT_SECRET="$(terraform output -raw access_header_check_client_secret)"`,
   `export EDGE_ECHO_URL="https://<site host>/__edge-location"`, then from the repository root
   `node scripts/edge-location-spoof-test.mjs`. Keep the printed lines; they hold no address and
   no real location.
4. `envs/edge/terraform.tfvars`: `visitor_location_headers = true`. `terraform plan` must show
   one addition, `module.edge.cloudflare_managed_transforms.this[0]`, and nothing else; apply.
   Run the script again (step 3's exports).
5. Read the second run:
   - every header `overwritten` and `equals request.cf`: Cloudflare replaces forged values. Keep
     the transform on; the API may read city and coordinates (GAP-MOD01-32) and staging may set
     `TRUST_EDGE_CITY_HEADER=true`.
   - any header `forged`: a client can set it. Set `visitor_location_headers = false` and apply;
     keep `TRUST_EDGE_CITY_HEADER=false`; impossible travel stays deferred.
   - `cf-ipcountry` `forged` in either run: the `new_country` alert can be fooled (GAP-MOD01-58).
6. Turn the echo off at once: `location_echo_edge = false` in `envs/staging`; the plan shows only
   the two destroys; apply.
7. Send both runs' lines to api-coordinator, who closes or adjusts GAP-MOD01-32 and GAP-MOD01-58.

### Translation snapshots bucket (owner, P-0341)

MOD-02 keeps each translation publish as a snapshot file (TRX-082). On a hosted environment that
file needs a bucket of its own, with no lifecycle rule, because a snapshot is the live catalogue
(GAP-MOD02-17, TRX-189). R2 is already enabled on the account (the five buckets above), and
Terraform's Cloudflare token already has **Workers R2 Storage Edit**.

1. In `envs/staging`: `terraform plan` must show **one addition**,
   `module.r2.cloudflare_r2_bucket.this["i18n_snapshots"]` (`staging-i18n-snapshots`), and no
   `cloudflare_r2_bucket_lifecycle` for it. Anything else: stop and report it. Then
   `terraform apply`.
2. Terraform gives the api and the worker `R2_BUCKET_I18N_SNAPSHOTS` (P-1169). The API writes
   each snapshot and the worker's `i18n.publish` check reads it, both with the media token
   (`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`), so that token must also reach
   `staging-i18n-snapshots` (Object Read & Write); without it a publish fails at the write.

### Staff test mailbox (owner, P-0342)

Admin C's acceptance on staging was not walked because no staff mailbox received the invite
(GAP-MOD01-55). Cloudflare Email Routing can give one staff address on a **subdomain** of the zone
and forward it to an inbox the owner already reads. The zone already has Email Routing on at its
apex (set up outside Terraform), so the subdomain gets only its own MX and SPF records, as plain DNS
records. The zone's own MX records are never touched: the plan refuses the zone itself, another
zone and deeper names. Terraform never manages the zone's Email Routing switch
(`cloudflare_email_routing_dns`): destroying that resource disables Email Routing for the whole
zone and removes the apex MX records (P-0360), and a test refuses it. The destination is personal
data and never goes in the repository.

1. Token: Terraform's Cloudflare token needs **Email Routing Rules Edit** (zone) and **Email
   Routing Addresses Edit** (account), beside the **DNS Edit** it already has.
2. Pick a subdomain no one uses for mail (not the Resend sending subdomain, MOD-11-OPS-01), e.g.
   `staff.<zone>`. In `envs/edge/terraform.tfvars`: `staff_mail_subdomain = "staff.<zone>"`
   (and `staff_mail_local_part` if not `admin-c`). In the shell only:
   `export TF_VAR_staff_mail_destination="<your inbox>"`.
3. `terraform plan` in `envs/edge` must show **six additions** and nothing else:
   `module.edge.cloudflare_dns_record.staff_mail_mx["route1"]`, `["route2"]` and `["route3"]`
   and `module.edge.cloudflare_dns_record.staff_mail_spf[0]` (MX and SPF records on the subdomain
   only), `module.edge.cloudflare_email_routing_address.staff[0]` and
   `module.edge.cloudflare_email_routing_rule.staff[0]`. Anything else, above all any
   `cloudflare_email_routing_dns`: stop and report it.
4. `terraform apply`. Cloudflare mails the destination a verification link: click it; nothing is
   forwarded before. `terraform output` is not needed: the address is `admin-c@staff.<zone>`.
5. Send a test message to the address and see it arrive; then invite Admin C on staging with
   that address and walk the link (GAP-MOD01-55). Report the result to api-coordinator.
6. To remove it later: `staff_mail_subdomain = ""` and apply. The plan must show only those six
   destroys, which touch the subdomain's records, the destination address and the rule; the apex
   routing and its MX records stay.

### One-time bootstrap (owner)

1. Generate and keep in the password manager: `ORIGIN_SHARED_SECRET` and `ADMIN_EDGE_SECRET`
   (each `openssl rand -hex 32`), the member token key pair (`JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`,
   Ed25519, `.env.example`),
   the staging backup key pair (`pnpm --filter @1minitman/worker backup:keygen`; only the public
   key goes on a host), and two R2 tokens (media and exports buckets; backups bucket).
2. `terraform apply` in `envs/staging` with `TF_VAR_admin_edge_secret` and
   `TF_VAR_origin_shared_secret` set (adds `RAILWAY_TOKEN` to the credentials above; with
   `pages_hosts.admin` set it also deploys the admin edge Worker, which needs both), then in
   `envs/edge` with `origin_hosts = { staging = "<api host>" }` and `TF_VAR_origin_secrets`.
3. Extensions and roles, in one shell that sets both names for both commands:
   `export APP_ENV=staging DATABASE_MIGRATION_URL=<Neon owner direct URL>`, then
   `pnpm db:migrate` and `pnpm db:roles`. `APP_ENV=staging` is required: the scripts also load
   `.env.development`, whose `APP_ENV=local` would otherwise ask for the throwaway local logins,
   and `pnpm db:roles` refuses that against any database not on this machine. Migration 0001
   creates PostGIS, citext and pgcrypto
   (`CREATE EXTENSION IF NOT EXISTS`); Neon allows all three for its owner role, so no separate
   step is needed. Then mark the database's environment, once, as the same owner (migration 0042,
   TRX-187, GAP-MOD00-45; no app login can write it, and the apps refuse to start against a
   database marked for another environment):
   `INSERT INTO app_environment (env) VALUES ('staging') ON CONFLICT (id) DO UPDATE SET env = EXCLUDED.env, set_at = now();`
   and read it back: `SELECT env, set_at, app_env() FROM app_environment;` must show `staging`
   twice. Production's row (`'production'`) is set the same way at go-live (MOD-19); production
   refuses to start without it.
4. Logins, as the Neon owner, one generated password each (`openssl rand -hex 24`), in the shape of
   `packages/db/roles/local-logins.sql`:
   `CREATE ROLE <login> LOGIN PASSWORD '<generated>' [BYPASSRLS] IN ROLE <group>;` for `app_api`,
   `app_admin_api` (BYPASSRLS), `app_worker` (BYPASSRLS), `app_queue` and `app_backup`
   (BYPASSRLS). If Neon refuses BYPASSRLS, stop and record it in GAP-MOD00-42 (g). Then
   `ALTER ROLE <queue login> SET role = 'app_queue';`, so every object pg-boss creates belongs to
   `app_queue`. Without it the worker creates them as the login, and the next `pnpm db:roles` stops
   with a hint: connect as the queue login and run `REASSIGN OWNED BY <queue login> TO app_queue;`
   and the `ALTER ROLE` above.
   Statement limits (P-1144): every `pnpm db:roles`, the deploy's own included, sets
   `statement_timeout` on each login for this database only (member API 5 s, admin API 15 s,
   worker 120 s; none for the migration, queue and backup logins). It needs the right to alter
   those logins, which the role that created them has (the Neon owner). If the migration login
   cannot (a dedicated migrator, GAP-MOD00-43 (c)), `db:roles` prints a warning per login and
   carries on: then run, as the Neon owner, once per login,
   `ALTER ROLE <login> IN DATABASE <database> SET statement_timeout = '<5000ms|15000ms|120000ms>';`.
5. Add the sealed variables of the table to each service.
6. Add the GitHub `staging` secrets and variables of "Continuous deployment" below. The first
   merge into `develop` then migrates, deploys and runs the smoke check. No repository is
   connected to the services, so nothing deploys without the gated migration step.
7. If CD is not set up yet: `railway up --service api` and `--service worker` from a clean
   checkout of `develop`, then run the smoke check by hand.
8. The first admins (`MOD-01-API-09` (d)): in `apps/api`, run
   `bun src/cli/bootstrap-admins.ts --env staging` with the inputs its header names
   (`ADMIN_DATABASE_URL`, `ADMIN_CONSOLE_ORIGIN`, the field key), from the password manager and
   never a file. The database's `app_environment` row (step 3) tells it the environment. Only
   while a database has no row yet, the fallback is the direct host (not the pooled one) with the
   start-up option `options=-c app.env=staging` (in a connection URL:
   `options=-c%20app.env%3Dstaging`); the transaction pooler does not pass start-up options on.
   With the row set, the pooled URL needs nothing.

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

**Production (P-1257).** `pnpm smoke:production --production`
(`apps/api/src/cli/production-smoke.ts`) is the read-only half of the staging check, for
production: every request is a GET, it signs nobody in, writes and sends nothing, and reads no
secret, so the R2 presign checks are left out. It asks `/health` first and stops unless it says
`production` (on `SMOKE_EXPECTED_VERSION`, else `GITHUB_SHA`, when set); then `/ready` through
Cloudflare (also with a forged `X-Origin-Secret`), a fresh worker heartbeat on the commit, the
origin lock's 404 for `/ready`, `/health`, `/health/worker` and forged Cloudflare headers, and
`GET /v1/config`, `GET /public/v1/config` and `GET /public/v1/plans` read against their contracts.
Inputs from the shell only: `SMOKE_TARGET=production`, `PRODUCTION_API_URL` and
`PRODUCTION_ORIGIN_URL` (`envs/production` output `api_origin_url`). It refuses, with exit 2 and
before any request, without both `SMOKE_TARGET=production` and `--production`, or for an address
that is not `https://`, is local, reserved or an IP, names another environment (`staging`, `dev`,
`preview` and the like), is the other address's host, or is a `STAGING_*_URL` host. It exits 1
when a check fails. The owner runs it after a production deploy; agents never run it. Running it
from the production deploy workflow is a separate owner item (an owner-OK pull request), not part
of this check.

### Staging attack baseline (owner)

P-1268 (TRX-1042). Two tools for setting the eight `security.detect.*` thresholds before launch
(GAP-MOD17-07) and for the first leg of MOD-19's J17 (a simulated credential-stuffing run is
detected). The owner runs both, against staging only; agents never do. Both read the database in
read-only transactions and print counts only, never an address, a network or an account. They
take their settings from Railway the same way as production step 8 above.

1. **Baseline.** What each rule would have counted over a past period of normal staging traffic:

   `railway run --service worker --environment staging -- pnpm --filter @1minitman/worker detect:baseline --days 7`

   For each rule it runs the rule's own query (the one `security.detect` runs) at the lowest
   threshold, over windows aligned as the job aligns them. It uses the rule's configured
   `window_minutes`, `--window <minutes>`, or 15. It prints, per rule:
   - the windows with activity;
   - the (window, network) pairs and their p50, p95, p99 and maximum;
   - how many pairs and windows each candidate threshold would have fired in (`--candidates 5,10,20`);
   - a suggestion: the next 1, 2 or 5 step at or above twice the maximum, and never below 5.

   `--json` gives the same report as JSON, and `--rule <rule>` limits it to one rule. A period of
   more than 5,000 windows for one rule is refused.

2. **Thresholds on staging.** In the console (A30), set
   `security.detect.credential_stuffing` (`{"window_minutes": …, "threshold": …}`) from the
   baseline. The run below needs it set: it refuses while the rule is off (null).
3. **Credential-stuffing run**, from your own machine, so the attempts come from your address:

   `railway run --service api --environment staging -- pnpm --filter @1minitman/api stuffing:run --target https://api-staging.1minitman.com --yes-owner`

   It sends failed password sign-ins for synthetic addresses (`stuffing-<run>-<n>@example.invalid`),
   so no account is touched. It stays under the `login.ip` limit, read from `rate_limit_policies`,
   in batches one limit span apart, all inside one detection window. If the threshold cannot be
   reached that way, it says so before sending. Then it waits for the window's detections and
   prints what each rule wrote during the run.

   Options:
   - `--past-limiter` sends everything at once. The limiter's refusals (429) are reported apart:
     the limiter never records them, so they are never counted as detections.
   - `--count`, `--rate` and `--no-wait` change how much is sent, how fast, and whether it waits.

   The exit code is 0 when the run is detected, or when no detection was expected (the warnings
   say why). It is 1 when a detection was expected and none came, and 2 when the run was refused.

   The run refuses before sending anything:
   - without `--yes-owner`;
   - for any host other than `api-staging.1minitman.com`, or one named with `--allow-host`;
   - for a host that looks like production (no label such as `staging` or `dev`), even when it is
     named with `--allow-host`;
   - for anything but https;
   - for an IP;
   - for a URL with a path or a user name;
   - when the settings it was given are production's (`APP_ENV`).

Afterwards, the production values come from the baseline: set them in the production console
under its approval rules. The rest of J17 (the approved deny rule synced to Cloudflare, the
incident and its clock, the second admin for an early unlock) is checked separately, once the
Cloudflare token exists.

## Messaging vendors (`MOD-11-OPS-01`)

E-mail leaves through Resend and SMS through Termii [OD-06]; push goes through Expo to APNs and
FCM. The owner does every step here: an agent holds no vendor account and never sees a key.
Names only below; every value stays in the password manager and in Railway's sealed variables.

| Vendor | What staging needs                                                           | Where it ends up                                                    |
| ------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Resend | A verified sending domain (SPF, DKIM, DMARC), an API key, a webhook endpoint | DNS by Terraform; `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET` sealed  |
| Termii | An approved sender ID, the API key, the Secret Key, the account's base URL   | `TERMII_API_KEY`, `TERMII_SECRET_KEY` sealed; the rest by Terraform |
| Expo   | An APNs key and an FCM service-account key on the EAS project                | Held by EAS; nothing on Railway                                     |

### Resend

1. Sign in at resend.com with the company account. **Domains, Add domain**: a subdomain kept
   for staging mail (Recommendation: `mail-staging.<zone_name>`, so staging mail can never hurt
   the reputation of the production domain). Region: EU (Ireland).
2. Resend shows three DNS records: a TXT (SPF) and an MX on `send.<domain>`, and a TXT (DKIM)
   on `resend._domainkey.<domain>`. Copy them into `mail_dns_records` in
   `envs/staging/terraform.tfvars`, with a DMARC record on `_dmarc.<domain>`
   (`v=DMARC1; p=none;` to start: Recommendation; tighten to `quarantine` before production).
   Set `email_from` there too. `terraform plan`, read it, `terraform apply`.
3. Back in Resend press **Verify DNS records** and wait for **Verified** (minutes, sometimes
   an hour).
4. **API Keys, Create API key**: permission **Sending access**, domain: the staging domain.
   Add it to the `api` and `worker` services on Railway as the sealed variable `RESEND_API_KEY`.
5. **Webhooks, Add endpoint**: `https://<api_hostname>/webhooks/resend`, events
   `email.bounced` and `email.complained`. Open the endpoint, copy its **Signing secret**
   (`whsec_…`) and add it as the sealed variable `RESEND_WEBHOOK_SECRET`.

### Termii

1. Sign in at accounts.termii.com with the company account and complete the business
   verification it asks for.
2. **Sender ID, Request sender ID**: the name members will see (at most 11 characters), with
   the use case "one-time codes and account notices". Approval is by the networks and can
   take days; nothing can be sent from it before.
3. **Settings, API**: copy the **API key**, the **Secret Key** and the **Base URL**. On the
   `api` service add the sealed variables `TERMII_API_KEY` and `TERMII_SECRET_KEY`, and on the
   `worker` service `TERMII_API_KEY` with the same value. Put the
   base URL (`https://<host>`, no trailing slash) and the approved sender ID in
   `terraform.tfvars` as `termii_base_url` and `termii_sender_id`, then `terraform apply`.
4. **Settings, Webhook**: set the event URL to `https://<api_hostname>/webhooks/termii`.
5. Add a small balance to the wallet: a test SMS cannot leave an empty one.

### Expo push (APNs and FCM)

Expo's push service sends with the credentials stored on the EAS project (`apps/mobile`,
owner `minitnetwork`). Both are uploaded from `apps/mobile` with `eas credentials`:

- **iOS**: an APNs key (`.p8`) of the Apple Developer account. `eas credentials`, iOS,
  **Push Notifications: Manage your Apple Push Notifications Key**; EAS can create it once
  signed in to Apple. It needs the app's bundle identifier, which is set before the first
  build (`app.config.ts`).
- **Android**: a Firebase project for the app's package, then Project settings, Service
  accounts, **Generate new private key**. `eas credentials`, Android, **Google Service
  Account, Manage your Google Service Account Key for Push Notifications (FCM V1)**, upload
  the JSON, and delete the downloaded file.
- Optional, `EXPO_PUSH_ACCESS_TOKEN`: only if "Enhanced security for push notifications" is
  turned on for the project; then it is a sealed variable of the worker, added with
  `MOD-11-API-02`.

A test push needs a device with a development build, which does not exist before the mobile
tasks; the push part of this task's check is carried by `MOD-11-API-02` (GAP-MOD11-10).

### Check: a test message leaves each vendor

From the owner's shell, with the staging values exported there and nowhere else
(`RESEND_API_KEY`, `EMAIL_FROM`, `TERMII_API_KEY`, `TERMII_SENDER_ID`, `TERMII_BASE_URL`,
and your own address and number as `TEST_EMAIL`, `TEST_PHONE` in international form
without the plus sign):

```sh
curl -sS https://api.resend.com/emails \
  -H "Authorization: Bearer $RESEND_API_KEY" -H "Content-Type: application/json" \
  -d "{\"from\":\"$EMAIL_FROM\",\"to\":[\"$TEST_EMAIL\"],\"subject\":\"1minitman staging test\",\"text\":\"Sent through Resend from the staging domain.\"}"

curl -sS "$TERMII_BASE_URL/api/sms/send" -H "Content-Type: application/json" \
  -d "{\"api_key\":\"$TERMII_API_KEY\",\"to\":\"$TEST_PHONE\",\"from\":\"$TERMII_SENDER_ID\",\"sms\":\"1minitman staging test\",\"type\":\"plain\",\"channel\":\"generic\"}"
```

- [ ] Resend answers with an `id`; the mail arrives, and its headers show `spf=pass`,
      `dkim=pass` and `dmarc=pass`.
- [ ] Termii answers with a `message_id`; the SMS arrives from the sender ID.
- [ ] Once `MOD-11-API-01` is deployed: Resend, Webhooks, the endpoint, **Send test event**
      shows a 200 from `/webhooks/resend`, and the Termii receipt of the test SMS shows a 200
      from `/webhooks/termii` (it also settles the receipt shape, GAP-MOD11-11).
- [ ] Record the two vendor ids and the date in the progress log. Never paste a key, an
      address or a number there.

## Product analytics: PostHog (`MOD-18-OPS-01`)

One PostHog project per environment, `1minitman staging` and `1minitman production`, on EU
Cloud. They capture as little as possible (MOD-18 §5, [WEB §8]): IP addresses dropped, and
autocapture, session replay, heatmaps, console logs, performance, web vitals, exceptions and
surveys all off. `apps/api/src/cli/posthog-bootstrap.ts` creates them and sets those settings.
It finds a project by name, so it can be run again: it puts back any setting that drifted, and
`--check` only reports. The owner runs it in their own shell, never CI:

1. Sign up at `https://eu.posthog.com` (the EU region; a project stays in the region it was
   made in).
2. Personal settings, Personal API keys: create a key with the scopes `organization:read` and
   `project:write`. Keep it in the password manager.
3. In `apps/api`, without putting the key in shell history:
   `read -rs POSTHOG_PERSONAL_API_KEY && export POSTHOG_PERSONAL_API_KEY`, then
   `bun src/cli/posthog-bootstrap.ts --check`, then `bun src/cli/posthog-bootstrap.ts`. If the
   key reads more than one organization, also set `POSTHOG_ORGANIZATION_ID`. Then
   `unset POSTHOG_PERSONAL_API_KEY`.
4. It prints each project's id, and no key of any kind. Copy each environment's project key, the
   public key clients send events with, from PostHog: the project, Settings, Project, "Project API
   key". Set it for the builds, for example `gh secret set EXPO_PUBLIC_POSTHOG_KEY --env staging`
   (it prompts for the value), and the same for `VITE_POSTHOG_KEY` and `PUBLIC_POSTHOG_KEY`, with
   `--env production` for production's key. `POSTHOG_HOST` stays `https://eu.i.posthog.com`
   (`.env.example`).

## Continuous deployment (`MOD-00-OPS-03`)

`.github/workflows/deploy.yml` runs on a push to `develop` (staging) or `production`, that is on a
merged pull request; never on a pull request and never by hand. It calls
`deploy-environment.yml`, whose jobs each enter the GitHub environment of the same name. The
`staging` job runs only when the repository variable `STAGING_DEPLOY_ENABLED` is `true` ("Deploy
switches" below).

1. **migrate**: `pnpm db:migrate`, then `pnpm db:roles`, with `DATABASE_MIGRATION_URL` and
   `APP_ENV` set to the environment (so the local throwaway logins are never created). If it
   fails, nothing is deployed.
2. **deploy**: the Railway CLI (5.74.0, release binary checked against a pinned SHA-256) sets
   `APP_VERSION` to the commit on both services with `--skip-deploys`, then
   `railway up --service api --ci` and `railway up --service worker --ci`. Railway builds each
   service from the checkout with `infra/docker/service.Dockerfile` (the service's Dockerfile path).
3. **smoke**: waits until `/health` through Cloudflare reports the commit (at most 10 minutes),
   then, on staging, `pnpm smoke:staging`. Production runs the wait only (input `health`, against
   its `PUBLIC_API_URL`); its smoke check with staff accounts is still to come (MOD-19 §7.9).
4. **pages**: builds site, admin and web and uploads them to Cloudflare Pages ("Cloudflare Pages
   and staging protection" below).

**Why the CLI and not Railway's GitHub trigger.** A connected repository makes Railway build on
every push by itself, in parallel with any migration step, so a new build could start before its
migration or after a failed one. With no repository connected (MOD-00-OPS-02) the workflow is
the only way code reaches Railway, and `needs:` orders the jobs. Railway still builds the image,
so there is no registry to pay for or secure.

Safeguards: actions pinned by commit hash, `permissions: contents: read`, checkouts without
persisted credentials (`railway up` uploads the working directory, minus what `.gitignore`
lists; the root `.dockerignore` then keeps `.env*`, Terraform files, `.git` and host builds out
of the image), and one deploy per branch at
a time (`concurrency`, never cancelled mid-migration). Migrations stay expand-then-contract
(1MM-DB-02): the old code keeps running against the new schema until the new deploy is live. A
failed deploy or smoke check fails the run; redeploy the previous deployment in the Railway
dashboard. Sentry's release is `APP_VERSION`; no source maps are uploaded (GAP-MOD00-43 (f)).

GitHub `staging` environment (owner, once; names only, values never in the repository):

| Kind     | Name                                       | Value                                                                         |
| -------- | ------------------------------------------ | ----------------------------------------------------------------------------- |
| Secret   | `DATABASE_MIGRATION_URL`                   | Neon owner's direct URL, the bootstrap login (GAP-MOD00-43 (c))               |
| Secret   | `RAILWAY_PROJECT_TOKEN`                    | Railway project token for the staging environment (project, Settings, Tokens) |
| Secret   | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | The staging media and exports R2 token (the smoke check writes to quarantine) |
| Secret   | `CLOUDFLARE_ACCOUNT_ID`                    | Exists; read as `R2_ACCOUNT_ID`                                               |
| Variable | `STAGING_API_URL`                          | `https://<staging api host>`                                                  |
| Variable | `STAGING_ORIGIN_URL`                       | Terraform output `api_origin_url`                                             |
| Variable | `R2_ENDPOINT`                              | Terraform output `r2_endpoint`                                                |
| Variable | `R2_BUCKET_QUARANTINE`                     | `module.r2.bucket_names` quarantine bucket (Terraform output `r2_buckets`)    |
| Rule     | Deployment branches                        | `develop` only                                                                |

The Railway project token is not Terraform's `RAILWAY_TOKEN` (an account or workspace token):
CI can deploy to staging and nothing else.

**Production is written but switched off** (GAP-MOD00-43 (g)). The `production` job runs only when
the repository variable `PRODUCTION_DEPLOY_ENABLED` is `true`. Before setting it, the owner
creates the GitHub `production` environment with required reviewers and deployment branch
`production` only, and adds its secrets and variables ("Production", "Variables, production").
Setting the variable first would let a run create the environment without protection. Every job
of the production run enters that environment, so each one waits for a reviewer's approval. The
production run migrates, deploys, waits until `/health` reports the commit and uploads the Pages
apps; it has no smoke check yet: that needs staff accounts and comes with production go-live.

## Deploy switches

Every workflow that reaches a hosted account is off until the owner turns it on, so merging
these workflows before the hosted resources and secrets exist runs nothing. Each switch is a
**repository variable** (Settings, Secrets and variables, Actions, Variables). Unset or any value
other than `true` means the job is skipped, not failed.

| Variable                    | Turns on                                                                                      | Set it after                                                                                                |
| --------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `STAGING_DEPLOY_ENABLED`    | `deploy.yml` job `staging` (migrate, Railway, smoke, Pages) and `preview.yml` (pull requests) | `envs/edge` and `envs/staging` applied, the bootstrap done, the `staging` and `preview` environments filled |
| `PRODUCTION_DEPLOY_ENABLED` | `deploy.yml` job `production` (migrate, Railway, the `/health` wait, Pages)                   | Steps 1 to 8 of "Production" (below), the protected `production` environment among them                     |

To pause staging deploys, set `STAGING_DEPLOY_ENABLED` to `false`; nothing else changes.

## Production (`MOD-19-OPS-01`)

`terraform/envs/production` mirrors `envs/staging` with the same modules (P-1136): buckets with
their own prefix, Neon, Upstash, Railway (`APP_ENV` `production`, backups wrapped by KMS), the API
record, its verification and mail records, Pages projects that go live from the `production`
branch, the admin edge Worker and the website maintenance Worker (off). It has no Cloudflare
Access (the apps are public) and none of staging's test tools. There is no AWS provider: the
owner creates the KMS key, and only its ARN and region reach the services. Agents never plan or
apply this root, and `infra.yml` never runs it: the owner applies it by hand. CI's `terraform`
job checks it without credentials (`validate`, and `terraform test` with mocked providers).

Nothing here is decided: every owner decision is listed in the pull request that added this root
(P-1136, D1 to D22). The evidence bucket (GAP-MOD04-57) is named by `R2_BUCKET_EVIDENCE` on the
API and the worker (P-1258); this root does not create it yet (an owner step). Until it is set,
evidence stays in the originals bucket and the services warn at start.

### Owner checklist, production

In this order. Names only; every value lives in the password manager or the owner's own copy of
a file that is never committed.

1. **State bucket and token.** Recommendation: a second private R2 bucket (EU jurisdiction) for
   production state, apart from staging's, and an R2 API token with Object Read & Write on that
   bucket only. R2 tokens are scoped by bucket, so no staging or CI token can read production
   state, which holds secrets.
2. **Backend.** In `envs/production`, copy `backend.hcl.example` to `backend.hcl` and fill
   `bucket` and the endpoint; the key is `production/terraform.tfstate`. Export the state token
   as `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in your shell only.
3. **tfvars.** Copy `terraform.tfvars.example` to `terraform.tfvars` and fill every `<owner>`
   value: `zone_name`, `api_hostname`, `bucket_prefix` (never `staging-`),
   `neon_history_retention_seconds`, `origin_check_subdomain`, `aws_region`, `kms_key_arn`, the
   three `pages_hosts`, and the messaging settings. Export `TF_VAR_cloudflare_account_id`,
   `TF_VAR_admin_edge_secret` and `TF_VAR_origin_shared_secret` (production's own values) and the
   provider credentials of "Credentials".
4. **Edge.** In each zone's `envs/edge` copy, add `origin_hosts.production` (the production
   `api_hostname`) and `origin_secrets.production` (production's `ORIGIN_SHARED_SECRET`, through
   `TF_VAR_origin_secrets` only), then plan and apply that root. A zone that holds only production
   hosts gets its own `envs/edge` apply.
5. **Apply, by the owner.** From `envs/production`: `terraform init -backend-config=backend.hcl`,
   `terraform plan` (read every line), `terraform apply`. Then `terraform output` gives the hosts,
   bucket names and origins for the steps below.
6. **Railway sealed variables.** Every row of "Variables, production" whose source is Railway
   sealed, on each service it names; then the bootstrap of "One-time bootstrap (owner)" with
   `APP_ENV=production` and the `app_environment` row `'production'`.
   **Evidence bucket (P-1258, GAP-MOD04-57), if production uses one:** create the bucket and its
   token (scoped to it and to quarantine), and set `R2_BUCKET_EVIDENCE` (with
   `R2_EVIDENCE_ACCESS_KEY_ID` and `R2_EVIDENCE_SECRET_ACCESS_KEY`) on the API and the worker
   **before any evidence is written**, that is before launch. Setting it later needs
   `pnpm --filter @1minitman/worker evidence:copy --bucket <name>` first (a dry run, then
   `--apply`), as on staging (docs/operations/1MM-OPS-HOSTED-SETTINGS.md, item 1 of section 13).
7. **GitHub `production` environment.** Settings, Environments, `production`: Required reviewers
   (every job of the production deploy waits for an approval), Deployment branches and tags,
   **Selected branches**, `production` only. Then its secrets and variables (the GitHub rows of
   "Variables, production").
8. **The ruleset.** Import `.github/rulesets/production.json` (Settings, Rules, Rulesets;
   1MM-STD-08 §4) so `production` takes changes only through reviewed pull requests.
9. **`PRODUCTION_DEPLOY_ENABLED`, last.** Set the repository variable to `true` ("Deploy
   switches"). The next merge into `production` then migrates, deploys, waits until `/health`
   at `PUBLIC_API_URL` reports the commit, and uploads the Pages apps, each job after its
   approval.

### Database first steps, production (owner)

P-1267 (TRX-1041; launch survey P-1255 item 7, B16). In this order, by the owner, once, on the
production database, after steps 1 to 6 of the checklist above and before step 9. Each step ends
with a read-back; stop at the first one that does not match. Run every command from a clean
checkout of the commit `production` will deploy. Agents never run any of it. Addresses and
passwords come from the password manager into the shell, never a file.

1. **Schema and roles.** `export APP_ENV=production DATABASE_MIGRATION_URL=<Neon owner direct
URL>`, then `pnpm db:migrate` and `pnpm db:roles` (as staging's bootstrap step 3).
   Read back: `pnpm db:status` lists nothing pending, and
   `SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1;` equals `LATEST_MIGRATION` in
   `packages/db/src/generated/migrations.ts` at that commit.
2. **The environment row.** As the Neon owner:
   `INSERT INTO app_environment (env) VALUES ('production') ON CONFLICT (id) DO UPDATE SET env = EXCLUDED.env, set_at = now();`
   Read back: `SELECT env, set_at, app_env() FROM app_environment;` shows `production` twice.
   The services refuse to start against a database marked for another environment.
3. **Logins, and the bypass check.** Create the five logins as staging's bootstrap step 4 (one
   generated password each; `BYPASSRLS` for the admin API, worker and backup logins only; the
   queue login's `ALTER ROLE … SET role = 'app_queue'`), then run `pnpm db:roles` again.
   Read back, as the Neon owner:

   ```sql
   SELECT g.rolname AS grp, r.rolname AS login, r.rolbypassrls AS bypass
     FROM pg_roles r
     JOIN pg_auth_members m ON m.member = r.oid
     JOIN pg_roles g ON g.oid = m.roleid
    WHERE r.rolcanlogin
      AND g.rolname IN ('app_api', 'app_admin_api', 'app_worker', 'app_queue', 'app_backup')
    ORDER BY 1;
   ```

   One login per group, and `bypass` is `false` for `app_api` and `app_queue`, `true` for the
   other three. A member-API login that bypasses row-level security would let any member query
   read every row: stop and fix it before anything else runs. Then the statement limits:
   `SELECT r.rolname, s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole WHERE s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database());`
   shows `statement_timeout` 5000ms, 15000ms and 120000ms on the member API, admin API and worker
   logins.

4. **Seeds.** The catalogues, remote-config keys and permissions are seeded by the migrations
   themselves; nothing else is seeded on production (`pnpm db:seed:legal-drafts` refuses it: the
   legal texts are published from the console, under approval). Read back:
   `SELECT count(*) FROM remote_config;` equals the number of keys in
   `packages/db/src/generated/remote-config-keys.ts` at that commit, and
   `SELECT count(*) FROM admin_permissions;` is not 0.
5. **The first admins.** `bun src/cli/bootstrap-admins.ts --env production …` in `apps/api`, as
   staging's bootstrap step 8. Read back: the two super-admin invites and the break-glass invite
   it printed; nobody else can sign in to the console yet.
6. **Translations: import.** With the API service's production settings injected and no local
   file read: `railway run --service api --environment production -- bun apps/api/src/cli/i18n-bundle.ts import`
   (not `pnpm i18n:import`, whose script loads `.env.development`). It inserts the keys the
   database lacks (English `published`, Naija and French `draft`), never overwrites a row, and
   writes nothing if any entry is bad. Read back:
   `SELECT locale, status, count(*) FROM i18n_strings GROUP BY 1, 2 ORDER BY 1, 2;` shows English
   `published` equal to the bundle's English key count, and Naija and French as drafts.
7. **Translations: publish.** In the console (A25, `/comms/translations`), publish English, with
   a reason; Naija and French only once reviewed. Read back:
   `SELECT locale, version, strings_count, published_at FROM i18n_publishes ORDER BY published_at DESC;`
   shows English version 1 with the step 6 count, and `GET <PUBLIC_API_URL>/v1/i18n/en` answers
   that version. Before a locale's first publish the API serves it as version 0, built from its
   `published` rows; the publish makes it a versioned snapshot the apps cache. A fresh import
   leaves nothing `reviewed`: the console's "Publish N changes" counts what a publish would change
   (`GET /admin/v1/i18n/pending`, P-1273), so it offers this first publish all the same.
8. **Translations: export check.** `railway run --service api --environment production -- bun apps/api/src/cli/i18n-bundle.ts export --check`
   exits 0: the bundle at that commit equals the published catalogue. Exit 1 lists the
   differences; nothing is written with `--check`.
9. **The launch-state audit.** `LAUNCH_AUDIT_DATABASE_URL=<production URL> pnpm --filter @1minitman/api launch:audit --expect <your copy of launch-audit.expect.example.json>`
   (read-only, MOD-19-QA-06) exits 0.

### Variables, production

Names only, from `.env.example` and the env schemas of `apps/api` and `apps/worker`. **Source**:
Terraform = a plain Railway variable `envs/production` sets; Railway sealed = added by the owner
and sealed; Railway plain = added by the owner, not secret; GitHub production env = a secret or
variable of the GitHub `production` environment; repo var = a repository variable; CD = set by the
deploy workflow. **Needed**: Y = production does not work without it; optional; feature = needed
by one feature (named); **must not be set** = production refuses it or must never hold it.
**Owner decision** names the decision of P-1136 the value waits for.

| Name                                                                                         | Service                       | Source                | Needed in production                                 | Secret | Owner decision |
| -------------------------------------------------------------------------------------------- | ----------------------------- | --------------------- | ---------------------------------------------------- | ------ | -------------- |
| `APP_ENV`                                                                                    | api, worker                   | Terraform             | Y (`production`)                                     | N      | N              |
| `LOG_LEVEL`                                                                                  | api, worker                   | Terraform             | optional (`info`)                                    | N      | N              |
| `API_PORT`                                                                                   | api                           | Terraform             | optional (`4000`)                                    | N      | N              |
| `APP_VERSION`                                                                                | api, worker                   | CD                    | Y (the deployed commit)                              | N      | N              |
| `CORS_ALLOWED_ORIGINS`                                                                       | api                           | Terraform             | Y                                                    | N      | N              |
| `R2_ACCOUNT_ID`, `R2_ENDPOINT`                                                               | api, worker                   | Terraform             | Y                                                    | N      | N              |
| `R2_BUCKET_QUARANTINE`, `_ORIGINALS`, `_VARIANTS`, `_EXPORTS`, `_BACKUPS`                    | api, worker                   | Terraform             | Y                                                    | N      | Y (D6)         |
| `R2_BUCKET_INVOICES`                                                                         | api, worker                   | Terraform             | feature (receipts)                                   | N      | Y (D6)         |
| `R2_BUCKET_I18N_SNAPSHOTS`                                                                   | api, worker                   | Terraform             | feature (catalogue publish)                          | N      | Y (D6)         |
| `ADMIN_CONSOLE_ORIGIN`, `PUBLIC_SITE_URL`                                                    | api, worker                   | Terraform             | Y                                                    | N      | Y (D2)         |
| `PUBLIC_API_URL`                                                                             | api, worker                   | Terraform             | feature (unsubscribe link, SMS webhook)              | N      | Y (D2)         |
| `AWS_REGION`, `AWS_KMS_KEY_ID`                                                               | api, worker                   | Terraform             | Y                                                    | N      | Y (D8)         |
| `BACKUP_ENCRYPTION`                                                                          | worker                        | Terraform             | Y (`kms`)                                            | N      | N              |
| `EMAIL_FROM`                                                                                 | api, worker                   | Terraform             | Y                                                    | N      | Y (D14)        |
| `TERMII_SENDER_ID`, `TERMII_BASE_URL`                                                        | api, worker                   | Terraform             | feature (SMS)                                        | N      | Y (D14)        |
| `DATABASE_URL`, `ADMIN_DATABASE_URL`                                                         | api                           | Railway sealed        | Y                                                    | Y      | Y (D5)         |
| `WORKER_DATABASE_URL`, `QUEUE_DATABASE_URL`                                                  | worker                        | Railway sealed        | Y                                                    | Y      | Y (D5)         |
| `BACKUP_DATABASE_URL`                                                                        | worker                        | Railway sealed        | Y (backups)                                          | Y      | Y (D15)        |
| `REDIS_URL`                                                                                  | api, worker                   | Railway sealed        | Y                                                    | Y      | Y (D6)         |
| `ORIGIN_SHARED_SECRET`                                                                       | api                           | Railway sealed        | Y                                                    | Y      | N              |
| `ADMIN_EDGE_SECRET`                                                                          | api                           | Railway sealed        | Y (admin console)                                    | Y      | Y (D9)         |
| `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY`                                                          | api                           | Railway sealed        | Y                                                    | Y      | N              |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`                                                   | api, worker                   | Railway sealed        | Y (media)                                            | Y      | N              |
| `R2_EVIDENCE_ACCESS_KEY_ID`, `R2_EVIDENCE_SECRET_ACCESS_KEY`                                 | api, worker                   | Railway sealed        | optional (else the media token, warned)              | Y      | Y (D7)         |
| `R2_BACKUPS_ACCESS_KEY_ID`, `R2_BACKUPS_SECRET_ACCESS_KEY`                                   | worker                        | Railway sealed        | Y (backups)                                          | Y      | N              |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`                                                 | api, worker                   | Railway sealed        | Y (KMS)                                              | Y      | Y (D8)         |
| `ERASURE_LOG_HMAC_KEY`                                                                       | worker                        | Railway sealed        | Y                                                    | Y      | N              |
| `ERASURE_LOG_HMAC_KEY_PREVIOUS`                                                              | worker                        | Railway sealed        | optional (rotation only)                             | Y      | N              |
| `RESEND_API_KEY`                                                                             | api, worker                   | Railway sealed        | Y                                                    | Y      | Y (D14)        |
| `RESEND_WEBHOOK_SECRET`                                                                      | api                           | Railway sealed        | feature (delivery events)                            | Y      | Y (D14)        |
| `TERMII_API_KEY`                                                                             | api, worker                   | Railway sealed        | feature (SMS)                                        | Y      | Y (D14)        |
| `TERMII_SECRET_KEY`                                                                          | api                           | Railway sealed        | feature (SMS webhooks)                               | Y      | Y (D14)        |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`                                                    | api, worker                   | Railway sealed        | optional (SMS fallback)                              | Y      | Y (D14)        |
| `TWILIO_MESSAGING_SERVICE_SID`                                                               | api, worker                   | Railway sealed        | feature (Twilio; the only sender production accepts) | N      | Y (D14)        |
| `TWILIO_FROM_NUMBER`                                                                         | api, worker                   | Railway sealed        | optional (ignored in production)                     | N      | N              |
| `SENTRY_DSN_API`, `SENTRY_DSN_WORKER`                                                        | api, worker                   | Railway sealed        | optional (empty turns Sentry off)                    | N      | Y (D13)        |
| `SENTRY_TRACES_SAMPLE_RATE`                                                                  | api                           | Railway plain         | optional                                             | N      | N              |
| `ALERTS_EMAIL_TO`, `ALERTS_EMAIL_FROM`                                                       | worker                        | Railway plain         | optional (warned)                                    | N      | Y (D19)        |
| `ALERTS_CHAT_WEBHOOK_URL`                                                                    | worker                        | Railway sealed        | optional (warned)                                    | Y      | Y (D19)        |
| `EXPO_PUSH_ACCESS_TOKEN`                                                                     | worker                        | Railway sealed        | optional                                             | Y      | N              |
| `REDIRECT_EVENTS_SECRET`                                                                     | api                           | Railway sealed        | feature (redirect events)                            | Y      | N              |
| `CMS_BUILD_TOKEN`, `CMS_PREVIEW_SECRET`                                                      | api                           | Railway sealed        | feature (CMS publish and preview)                    | Y      | N              |
| `PUBLIC_FORM_TOKEN_KEY`                                                                      | api                           | Railway sealed        | feature (public forms)                               | Y      | N              |
| `TRIAL_IDENTITY_KEY`                                                                         | api, worker                   | Railway sealed        | feature (web trial)                                  | Y      | N              |
| `FLUTTERWAVE_SECRET_KEY`                                                                     | api, worker                   | Railway sealed        | feature (web checkout)                               | Y      | Y (D16)        |
| `FLUTTERWAVE_WEBHOOK_HASH`                                                                   | api                           | Railway sealed        | feature (web checkout)                               | Y      | Y (D16)        |
| `BILLING_WEB_URL`                                                                            | api                           | Railway plain         | feature (web checkout)                               | N      | Y (D2)         |
| `REVENUECAT_WEBHOOK_AUTH`                                                                    | api                           | Railway sealed        | feature (store billing)                              | Y      | Y (D16)        |
| `REVENUECAT_SECRET_API_KEY`                                                                  | worker                        | Railway sealed        | feature (store billing sync)                         | Y      | Y (D16)        |
| `GOOGLE_OAUTH_WEB_CLIENT_ID`, `GOOGLE_OAUTH_IOS_CLIENT_ID`, `GOOGLE_OAUTH_ANDROID_CLIENT_ID` | api                           | Railway plain         | feature (Google sign-in)                             | N      | Y (D16)        |
| `APPLE_SERVICES_ID`, `APPLE_APP_BUNDLE_ID`                                                   | api                           | Railway plain         | feature (Apple sign-in)                              | N      | Y (D16)        |
| `TRUST_EDGE_CITY_HEADER`                                                                     | api                           | Railway plain         | optional (unset until GAP-MOD03-90)                  | N      | N              |
| `PG_DUMP_PATH`                                                                               | worker                        | none                  | optional (the image has `pg_dump`)                   | N      | N              |
| `I18N_SNAPSHOT_DIR`                                                                          | api, worker                   | none                  | optional (local store; not set on hosts)             | N      | N              |
| `FIELD_ENCRYPTION_KEY`                                                                       | api, worker                   | none                  | **must not be set** (refused; KMS wraps)             | Y      | N              |
| `BACKUP_PUBLIC_KEY`                                                                          | worker                        | none                  | **must not be set** (key pair mode refused)          | N      | N              |
| `BACKUP_PRIVATE_KEY`                                                                         | worker                        | none                  | **must not be set** (never on a host)                | Y      | N              |
| `PWNED_RANGE_URL`                                                                            | api                           | none                  | **must not be set** (local only)                     | N      | N              |
| `SIM_SWAP_SIGNAL`                                                                            | api                           | none                  | **must not be set** (stays `off`)                    | N      | N              |
| `DATABASE_MIGRATION_URL`                                                                     | CD migrate                    | GitHub production env | Y (secret)                                           | Y      | Y (D5)         |
| `RAILWAY_PROJECT_TOKEN`                                                                      | CD deploy                     | GitHub production env | Y (secret)                                           | Y      | N              |
| `CLOUDFLARE_ACCOUNT_ID`                                                                      | CD pages                      | GitHub production env | Y (secret)                                           | N      | N              |
| `CLOUDFLARE_PAGES_API_TOKEN`                                                                 | CD pages                      | GitHub production env | Y (secret)                                           | Y      | Y (D21)        |
| `PUBLIC_API_URL`                                                                             | CD readiness wait, site build | GitHub production env | Y (variable)                                         | N      | Y (D2)         |
| `VITE_API_URL`, `PUBLIC_SITE_URL`                                                            | CD pages                      | GitHub production env | Y (variable)                                         | N      | Y (D2)         |
| `PRODUCTION_DEPLOY_ENABLED`                                                                  | CD                            | repo var              | Y, set last                                          | N      | Y (D20)        |

The build settings of the Pages job that `VITE_APP_ENV`, `VITE_RELEASE` and the Sentry DSNs add
come with their own pull request (#1094), as GitHub `production` environment variables. Never in
production: the GitHub secrets `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` (no Access),
`STAGING_API_URL`, `STAGING_ORIGIN_URL` and the smoke check's R2 settings (no staging smoke).
Terraform's own inputs (`TF_VAR_admin_edge_secret`, `TF_VAR_origin_shared_secret`, the provider
credentials) stay in the owner's shell. Not read by any service yet, so not set: `APPLE_TEAM_ID`,
`APPLE_SIGN_IN_KEY_ID`, `APPLE_SIGN_IN_PRIVATE_KEY`, `TWILIO_VERIFY_SERVICE_SID`,
`GOOGLE_PLACES_API_KEY`, `DAILY_API_KEY`.

## Cloudflare Pages and staging protection (`MOD-00-OPS-04`)

**Projects.** Terraform (`envs/staging`, module `pages_projects`) creates three Direct Upload
projects, `1minitman-staging-site`, `1minitman-staging-admin` and `1minitman-staging-web`, with
production branch `develop`. A host in `pages_hosts` gets its Pages custom domain and a proxied
CNAME to `<project>.pages.dev`; a host may live in another zone (the console's own domain,
1MM-ADR-0028) by naming `zone_name`. That zone's settings come from its own `envs/edge` apply
(one root per zone). The three origins are added to the API's `CORS_ALLOWED_ORIGINS`.

**Why Direct Upload and not Cloudflare's Git integration** (GAP-MOD00-44 (a)). CI builds the
apps exactly as `verify` tested them, with the pinned Node and lock file and the settings of
one GitHub environment; the client-bundle check runs on the very files uploaded; the API is
deployed before its clients; fork pull requests never build with a Cloudflare credential; and
Cloudflare needs no GitHub app with read access to the repository. The cost: Direct Upload
projects have no deploy hooks and cannot be switched to Git later, so the website's CMS rebuild
(`site.publish`) is decided in `MOD-15-OPS-01`.

**Uploads.** `wrangler pages deploy` (Wrangler 4.160.1, run with `npx`) from the app's folder,
so a `functions/` folder is uploaded with it:

- Staging: `deploy-environment.yml` job `pages`, after `deploy` and `smoke`, builds site, admin
  and web, runs `pnpm check:client-bundles`, adds `X-Robots-Tag: noindex` to every file of
  staging ([WEB §7]) and uploads each `dist/` as branch `develop` (the live deployment).
- Pull requests: `preview.yml` builds admin and web against the staging API and uploads each as
  branch `pr-<number>`, a preview at `pr-<number>.<project>.pages.dev` [TR §4.4]. It runs on
  `pull_request` only, never for a fork or Dependabot, and only when a file under `apps/admin`,
  `apps/web`, `packages/`, the lock file or the workflow changed. A second job with
  `pull-requests: write` alone, which checks out nothing, posts the two links as one comment and
  edits it on each push. Previews call the staging API, whose CORS list holds exact origins only,
  so API calls from a preview are refused until GAP-MOD00-44 (d) is settled.

**Staging protection** (GAP-MOD00-44 (e)). Module `access_app` puts one Cloudflare Access
application in front of every staging Pages host: each custom host, each `<project>.pages.dev`
and every preview under `*.<project>.pages.dev`. Zero Trust Free (up to 50 users, no cost). Sign-in
is Cloudflare's one-time PIN by e-mail, so no identity provider is configured. Only the
addresses in `access_allowed_emails` or the domains in `access_allowed_email_domains` get in;
both live in the uncommitted `terraform.tfvars`, and `plan` fails while both are empty. The API
host is not behind Access (the member app, the smoke check and the origin lock need it).

Owner, once:

1. Cloudflare dashboard, Zero Trust: create the organisation (team name) on the **Free** plan.
2. Extend Terraform's `CLOUDFLARE_API_TOKEN` with **Account, Cloudflare Pages, Edit** and
   **Account, Access: Apps and Policies, Edit** (it already has DNS Edit); add the zone of any
   host outside `zone_name` to the token's zones.
3. Create CI's own token, **Account, Cloudflare Pages, Edit** and nothing else. It is account
   wide (Cloudflare cannot limit it to one project), so anyone who can change a workflow on a
   branch of this repository can upload to a staging project; every such change is reviewed.
4. In `envs/staging/terraform.tfvars`: `pages_hosts` (optional) and `access_allowed_emails` or
   `access_allowed_email_domains`; then `plan` and `apply`.
5. GitHub environments (names only; values never in the repository):

| Environment | Kind     | Name                                             | Value                                                                                                                              |
| ----------- | -------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `staging`   | Secret   | `CLOUDFLARE_PAGES_API_TOKEN`                     | CI's Pages token (step 3)                                                                                                          |
| `staging`   | Secret   | `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | A Cloudflare Access service token allowed to read the staging site; the deploy's header check sends it (`MOD-00-OPS-03` follow-up) |
| `staging`   | Variable | `VITE_API_URL`                                   | `https://<staging api host>` (same as `STAGING_API_URL`)                                                                           |
| `staging`   | Variable | `PUBLIC_API_URL`                                 | The same value                                                                                                                     |
| `staging`   | Variable | `PUBLIC_SITE_URL`                                | The site's first entry of the Terraform output `pages_origins`                                                                     |
| `preview`   | Secret   | `CLOUDFLARE_PAGES_API_TOKEN`                     | The same token                                                                                                                     |
| `preview`   | Secret   | `CLOUDFLARE_ACCOUNT_ID`                          | The account id                                                                                                                     |
| `preview`   | Variable | `VITE_API_URL`                                   | `https://<staging api host>`                                                                                                       |
| `preview`   | Rule     | Deployment branches                              | None (pull request branches have any name); no required reviewers                                                                  |

6. Repository variable `STAGING_DEPLOY_ENABLED` = `true` (above).

If Cloudflare refuses an Access destination on `pages.dev` at `apply`, remove those entries
and turn on the project's own "Enable access policy" for previews in the Pages dashboard
instead (GAP-MOD00-44 (e)).

**A service token for the deploy's header check** (`MOD-00-OPS-01` follow-up). The deploy reads
the staging site to check its headers (`check:deployed-headers`), and a program cannot sign in by
e-mail. With `access_header_check_token = true` in `envs/staging/terraform.tfvars` (it needs
`pages_hosts.site`), the website's custom host leaves the shared Access application and gets one
of its own, `1minitman staging site`, with the same e-mail allow list plus a Service Auth policy
for a new service token, `header-check` (valid one year). It is off by default, so nothing
changes until it is turned on.

**Reach: the website's custom host only.** A service token passes Access on every host of the
application it is attached to. The console host forwards `/admin/v1` to the API, so the token is
never attached to the application that covers the console; preconditions in the staging
root stop the plan with an error if it ever is, and `terraform test` holds them with mocked
providers (`envs/staging/tests`, run by the CI job `terraform`; `modules/access_app/tests`, run
by hand). The token's client secret exists
once, at creation, and is kept in the Terraform state (the state bucket is private; treat the
state as a secret).

Owner, once, in `infra/terraform/envs/staging`. Do not start a staging deploy between steps 3
and 4: the old token stops working on the site at step 3.

1. Terraform's `CLOUDFLARE_API_TOKEN` also needs **Account, Access: Service Tokens, Edit**; add it
   if `plan` reports a permission error.
2. Set `access_header_check_token = true` in `terraform.tfvars`.
3. `terraform plan`: expect the site application to add, with the destination `<site host>/*`,
   and the shared Access application to change in place (the website's host leaves its
   destinations; a policy added by hand in the dashboard leaves its policies). On a first run
   its allow-list policy, the service token and the token's policy add too; the attempt of
   11 Dec 2026 already made those three, so they show no change now. Nothing else. Then
   `terraform apply`. The website's host is never without Access: Terraform creates the site's
   application first and only then takes the host out of the shared one, so for a moment both
   cover it, the shared one as the bare host and the site's as `<site host>/*` (the host and
   every path under it). Cloudflare refuses the same bare host in two applications (409, code
   12132, on 11 Dec 2026); whether it takes this pair is not documented. If it refuses again,
   the apply stops at the site application with the shared one unchanged and the host still
   protected: stop there and report it; do not remove the host from the shared application by
   hand to get past it.
4. Copy the two values into the GitHub `staging` environment's secrets without printing them to
   a shared log, for example:
   `terraform output -raw access_header_check_client_id | gh secret set CF_ACCESS_CLIENT_ID --env staging`
   and the same with `access_header_check_client_secret` and `CF_ACCESS_CLIENT_SECRET`.
5. Only now delete the service token and the Service Auth policy that were made by hand in the
   Zero Trust dashboard; nothing uses them any more. (Importing the hand-made token instead is
   not offered: an imported token has no client secret in the state.)
6. `terraform output access_header_check_expires_at` gives the day the token stops working. Put
   that date in the owner's calendar and in the open items
   ([1MM-LOG-04](../docs/1MM-LOG-04-OPEN-DECISIONS-AND-FOLLOW-UPS.md)); nothing in the repository
   can warn before it. To replace it:
   `terraform apply -replace='module.access_site[0].cloudflare_zero_trust_access_service_token.reader[0]'`,
   then step 4 again. An expired token shows as a failed header check in the staging deploy.

The local equivalents (PostgreSQL 16 + PostGIS, Redis) are in `docker-compose.yml` at the repo root.
