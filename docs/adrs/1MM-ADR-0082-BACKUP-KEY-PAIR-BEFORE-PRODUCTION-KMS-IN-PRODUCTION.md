# 1MM-ADR-0082 · Backup data keys: a key pair before production, KMS in production

|                  |                                                                                                                                                                                                                                                                             |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Status**       | Proposed                                                                                                                                                                                                                                                                    |
| **Date decided** | 29 Nov 2026 (proposed)                                                                                                                                                                                                                                                      |
| **Decided by**   | Owner decision of 29 Nov 2026 (zero cost before production; AWS only as a production go-live requirement), which amends TRX-011 and item (d) of GAP-MOD00-40. The mechanism is an engineering recommendation; accepted on a code owner's approving review (1MM-STD-02 §6.2) |
| **Sources**      | TRX-011, [TR §10.3], [TR §4.3], [TR §4.4], GAP-MOD00-40, 1MM-ADR-0022, `apps/worker/src/backups/`, RFC 7748 (X25519), RFC 5869 (HKDF), RFC 9180 (HPKE, the pattern followed)                                                                                                |
| **Affects**      | `apps/worker` (`backups.dump`, the restore runbook, `backup:keygen`), `.env.example`, MOD-00-OPS-01, MOD-00-OPS-02, MOD-19-OPS-01                                                                                                                                           |

## Context

TRX-011 says dumps are encrypted client-side with a KMS data key before upload, and
`MOD-00-WRK-02` built exactly that. A KMS key costs about $1 a month and needs an AWS account
before anything is live. The owner decided on 29 Nov 2026 that nothing is spent before
production and that AWS is required only for production go-live. Local and staging still need
encrypted, restorable dumps, so the restore runbook can be proven on staging (MOD-00-OPS-02).

## Decision

1. `BACKUP_ENCRYPTION` selects how each dump's data key is wrapped: `keypair` or `kms`.
   Outside production the default is `keypair`. In production only `kms` is accepted and an
   empty value means `kms`: `loadEnv()` refuses to start the worker with `keypair`, and
   `backupSettingsFromEnv()` returns a refusal that fails `backups.dump` in every environment.
2. `keypair` mode (`createKeyPairDataKeys`, `node:crypto` only, no new dependency): a fresh
   32-byte data key per dump is sealed to an X25519 public key, as in HPKE base mode: an
   ephemeral X25519 key pair, ECDH, HKDF-SHA256 (salt = ephemeral public key ‖ recipient public
   key, info bound to `purpose=backups.dump`), AES-256-GCM over the data key. The wrapped form is
   101 bytes: version, an 8-byte key id (SHA-256 of the public key), the ephemeral public key,
   the nonce, the sealed key and tag; the first three are authenticated.
3. The worker holds `BACKUP_PUBLIC_KEY` only. The private key is created with
   `pnpm --filter @1minitman/worker backup:keygen`, kept offline in the password manager, and
   given as `BACKUP_PRIVATE_KEY` to `src/cli/restore-dump.ts` for one restore. The worker refuses
   to start with `BACKUP_PRIVATE_KEY` set outside `local`.
4. The envelope becomes `1MMDUMP2`: a mode byte (1 `kms`, 2 `keypair`) follows the magic and is
   authenticated with every chunk. `1MMDUMP1` files are still read, as `kms`. A restore given
   data keys of the other mode is refused (`KeyModeMismatchError`) before any key is unwrapped.
5. `kms` mode (`createKmsDataKeys`) is unchanged and stays in the code, tested against a fake KMS.

## Alternatives considered

- KMS everywhere (TRX-011 as written): costs money and an AWS account before production.
  Rejected by the owner decision.
- A symmetric key held by the worker: a leaked worker host could read every old dump. Analysis.
- age or GnuPG on the dump: a new tool in the worker image and a second format. Analysis.

## Consequences

- No spend before production. A staging dump cannot be read by anyone holding only the worker's
  settings; losing the private key loses those dumps (staging data is synthetic, ADR-0023).
- Production go-live needs the AWS account, the KMS key and its grants (listed in
  1MM-DEFERRED-GO-LIVE-DECISIONS §5).
- Two code paths to keep tested; the mode byte keeps them apart.
- A key-pair dump proves secrecy, not origin: anyone holding the public key and write access to
  the `backups` bucket could place a dump that restores. KMS mode limits that to principals
  allowed `kms:GenerateDataKey`. Before production this is accepted (synthetic data, bucket
  credentials scoped to backups only, 1MM-DB-05 §13.1); production uses KMS. Analysis.
- A private key pasted into `BACKUP_PUBLIC_KEY` as raw base64 cannot be told from a public key,
  and would seal dumps to a key nobody holds. `backups.dump` therefore logs the key id with each
  dump; OPS-02 compares it with the id `backup:keygen` printed, and the staging restore drill
  proves the pair.

## How it is applied

`apps/worker/src/backups/{data-keys,envelope,settings,restore}.ts`, `src/config/env.ts`,
`src/cli/restore-dump.ts`, `src/cli/backup-keygen.ts`. Tests: key-pair round trip, wrong and
missing private key, mode mismatch both ways, production with `keypair` refused (settings and
start-up), production with `kms` accepted, `keypair` mode asks for no AWS setting, and the end to
end dump and restore in `keypair` mode.

## Revisit when

Production go-live (KMS becomes live), or a decision to run staging on KMS as well.
