# 1MM-ADR-0083 · Field encryption and staging infrastructure: a local master key before production, AWS at go-live

|                  |                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Status**       | Proposed                                                                                                                                                                                                                                                                                                            |
| **Date decided** | 29 Nov 2026 (proposed)                                                                                                                                                                                                                                                                                              |
| **Decided by**   | Owner decision of 29 Nov 2026, extending the one recorded in 1MM-ADR-0082 (zero cost before production; AWS only at production go-live). It amends TRX-057 and the staging scope of MOD-00-OPS-01. The setting name is an engineering recommendation; accepted on a code owner's approving review (1MM-STD-02 §6.2) |
| **Sources**      | TRX-057, TRX-011, [TR §13], 1MM-ADR-0082, 1MM-ADR-0022, 1MM-ADR-0023, 1MM-DB-06 §4, 1MM-STD-12 §6, MOD-00-OPS-01, MOD-19-OPS-01, `packages/db/migrations/0001_baseline_v3_4.sql` (column comments)                                                                                                                  |
| **Affects**      | The shared field-encryption helper (first writer MOD-01-API-04), `.env.example`, MOD-00-OPS-01 (staging Terraform), MOD-06 (Rekognition), MOD-19-OPS-01, 1MM-DEFERRED-GO-LIVE-DECISIONS §5                                                                                                                          |

## Context

TRX-057 says the data keys that encrypt the nine `_enc` columns come from AWS KMS
`GenerateDataKey`. MOD-00-OPS-01 planned a KMS key and a Rekognition role in the staging
Terraform. Both need an AWS account and cost money before anything is live. On 29 Nov 2026 the
owner extended the decision behind 1MM-ADR-0082: nothing is spent before production, and AWS is
required only at production go-live.

No field-encryption code exists yet: a repository search on 29 Nov 2026 found no reader or writer
of an `_enc` column and no KMS call outside the backup worker (1MM-ADR-0082). The first writer is
MOD-01-API-04. This record is therefore a decision and documentation change only.

## Decision

1. **Field encryption before production.** The envelope format of TRX-057 is unchanged
   (AES-256-GCM, `version byte ‖ key id ‖ nonce ‖ ciphertext ‖ tag`, data keys cached briefly in
   memory). Outside production the data keys are wrapped by a free local master key held as a host
   secret: an environment variable set on the host, never committed, one distinct key per
   environment. The key id in each ciphertext names the master key that wrapped it, so a later
   move to KMS can be told apart and re-wrapped.
2. **Field encryption in production.** KMS is mandatory. The helper refuses the local master key
   when `APP_ENV=production`, as the worker does for `BACKUP_ENCRYPTION=keypair`.
3. **Recommendation: the setting name.** `FIELD_ENCRYPTION_KEY`, 32 random bytes encoded in
   base64 (for example `openssl rand -base64 32`). It appears in `.env.example` only as a commented
   placeholder with no value. The helper (MOD-01-API-04) adds it to the environment schema.
4. **Staging infrastructure (MOD-00-OPS-01).** The staging Terraform creates no AWS KMS key and no
   Rekognition role. Both are created only at production go-live: the KMS key in MOD-19-OPS-01
   (backups, 1MM-ADR-0082, and field encryption), the Rekognition role with
   Black Badge (MOD-06) when it goes live in production.
5. **The applied migration is not edited.** The column comments in
   `0001_baseline_v3_4.sql` still say "KMS" (for example `payload_enc`, `email_enc`, `code_enc`
   and the TOTP secret of `admin_mfa_factors`). Applied migrations are never edited (1MM-DB-02);
   those comments describe production, and this record governs the environments before it.

## Alternatives considered

- KMS everywhere (TRX-057 as written): costs money and an AWS account before production.
  Rejected by the owner decision.
- A key pair, as for backups (1MM-ADR-0082): the API must both write and read the columns, so it
  would hold the private key anyway; a key pair adds nothing over a symmetric master key here.
  Analysis.
- No encryption before production: the code path that production runs would go untested, and a
  staging column would differ from a production one. Analysis.

## Consequences

- No spend before production. Staging data is synthetic (1MM-ADR-0023), so a leaked staging
  master key exposes no member.
- Losing a master key loses the columns it wrapped in that environment. The key is kept in the
  password manager beside the host secret.
- Two key-wrapping paths to keep tested; the key id separates them.
- Production go-live needs the AWS account, the KMS key with grants for the API and the worker,
  and the Rekognition role (1MM-DEFERRED-GO-LIVE-DECISIONS §5).
- Text that said "KMS" for staging is amended with history kept: TRX-057, 1MM-ADR-0022,
  1MM-ADR-0023, 1MM-DB-06, 1MM-STD-11, 1MM-STD-12, the MOD-00 plan, the planner, USAGE,
  `infra/README.md` and `.env.example`.

## How it is applied

Documentation now. In code, by MOD-01-API-04 when it builds the shared helper: a local master-key
adapter and a KMS adapter behind one port, production refusing the local adapter, tests for both
and for the refusal. MOD-00-OPS-01 omits the KMS key and the Rekognition role from staging.

## Revisit when

Production go-live (KMS and Rekognition become live), or a decision to run staging on KMS as well.
