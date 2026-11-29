// Creates the X25519 key pair that seals each dump's data key before production (TRX-011 as
// amended 29 Nov 2026, 1MM-ADR-0082):
//
//   pnpm --filter @1minitman/worker backup:keygen
//
// Prints both keys to this terminal and writes nothing to disk. One pair per environment
// (staging and any other non-production host); production uses KMS instead.
import { generateKeyPairText } from '../backups/data-keys';

const pair = generateKeyPairText();
console.log(
  [
    `Backup key pair (key id ${pair.keyId})`,
    '',
    'Public key: set as BACKUP_PUBLIC_KEY on the worker of this environment (a sealed variable):',
    `  ${pair.publicKey}`,
    '',
    'Private key: store it now in the password manager, in an item named after the environment',
    'and the key id above. It is needed for every restore and cannot be recovered: without it the',
    'dumps sealed to this public key can never be read. Never commit it, never put it in an env',
    'file or on a host; the restore runbook passes it as BACKUP_PRIVATE_KEY for one restore only.',
    `  ${pair.privateKey}`,
    '',
    'Clear this terminal (and its scrollback) once the private key is stored.',
  ].join('\n'),
);
