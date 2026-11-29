# Infrastructure

Hosting decisions are fixed (OD-06, OD-11): Cloudflare free plan at the edge, Railway for the API and
worker (EU West), Neon PostgreSQL + PostGIS and Upstash Redis (Frankfurt), Cloudflare R2 for media.

| Path                                      | What it is                                                                                   |
| ----------------------------------------- | -------------------------------------------------------------------------------------------- |
| `docker/service.Dockerfile`               | Image for the API and the worker (`--build-arg SERVICE=api                                   | worker`). |
| `railway/api.json`, `railway/worker.json` | Railway config-as-code. In each Railway service set "Config file path" to the matching file. |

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
| `terraform/envs/staging`            | Root for staging: buckets, Neon, Upstash, the proxied API record. Production becomes `envs/production` with the same calls  |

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

The local equivalents (PostgreSQL 16 + PostGIS, Redis) are in `docker-compose.yml` at the repo root.
