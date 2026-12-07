# 1MM-ADR-0084 · Admin passkeys: `@simplewebauthn/server`, relying party from the console's origin

|                  |                                                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Status**       | Proposed                                                                                                                                    |
| **Date decided** | 7 Dec 2026 (proposed)                                                                                                                       |
| **Decided by**   | Engineering recommendation awaiting a code owner's approving review (1MM-STD-02 §6.2); the library is the approved choice of 1MM-RES-01 §11 |
| **Sources**      | 1MM-RES-01 (WebAuthn passkeys for admins; build order row 11), 1MM-ADR-0028, MOD-01 plan rule 13 and §4, GAP-MOD01-01, 1MM-STD-08 §12       |
| **Affects**      | `apps/api` (admin-access), `.env.example`, MOD-01-ADM-01 (`@simplewebauthn/browser`), staging and production settings                       |

## Context

MOD-01 rule 13 requires WebAuthn passkeys with user verification and a refusal plus a
`passkey_anomaly` alert when a signature counter goes backwards. Verifying attestations and
assertions by hand (CBOR, COSE keys, several signature algorithms, client-data checks) is
security code with a long tail of edge cases. 1MM-RES-01 names `@simplewebauthn/server` (MIT) as
the approved server library for MOD-01-API-04. A passkey is bound to a relying-party id, a host
name: a passkey made for one host never works on another.

## Decision

1. **Library.** `apps/api` depends on `@simplewebauthn/server` 14.1.0 (MIT, no install script,
   published 6 Nov 2026, past the 3-day age guard). Only `infrastructure/passkey-verifier.ts`
   imports it; the use case sees a `PasskeyVerifier` port.
2. **Relying party.** A new setting, `ADMIN_CONSOLE_ORIGIN` (`https://admin.<domain>`), gives the
   expected origin; its host is the relying-party id. Empty: the passkey endpoints answer 503
   `dependency_unavailable` and TOTP sign-in works as before.
3. **Checks.** User verification is required on both ceremonies; attestation is `none` (no
   authenticator allow-list); the signature counter is compared by the use case, not the
   library, so a regression is recorded as `passkey_anomaly` before the refusal.

## Alternatives considered

- **Own verification code.** Rejected: more security-critical code to own than the feature needs.
- **Better Auth or another framework.** Rejected in 1MM-RES-01: it brings its own tables.
- **Relying-party id from the request's host.** Rejected: a forwarded host header could choose it.

## Consequences

- One runtime dependency and its ten transitive packages (`@peculiar/*` ASN.1 and X.509,
  `@levischuck/tiny-cbor`, `@hexagon/base64`, `reflect-metadata`).
- `ADMIN_CONSOLE_ORIGIN` must not change once staff hold passkeys; changing the console host
  means every admin enrols a new passkey.

## How it is applied

`createPasskeyVerifier(env.ADMIN_CONSOLE_ORIGIN)` in `apps/api/src/main.ts`; the tests drive the
real library with a software authenticator (`software-authenticator.test-support.ts`).

## Revisit when

A major version of the library changes its verification API, or the console moves host.
