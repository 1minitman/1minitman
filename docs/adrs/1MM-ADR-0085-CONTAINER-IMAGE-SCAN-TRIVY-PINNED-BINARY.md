# 1MM-ADR-0085 · Container image scan: Trivy as a checksum-pinned binary in CI

|                  |                                                                                                                                                                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Status**       | Accepted                                                                                                                                                                                                                      |
| **Date decided** | 8 Dec 2026                                                                                                                                                                                                                    |
| **Decided by**   | Owner decision of 8 Dec 2026 ("I accept ADR-0085"), given to the coordinator and passed on by it; proposed the same day by engineering. TRX-061 leaves the tool to an ADR; 1MM-RES-01 §security names Trivy as the candidate. |
| **Sources**      | [TR §13.4], TRX-061, GAP-STD11-03, THR-67 (1MM-STD-11), 1MM-RES-01 (security tools; adoption row 9), `infra/docker/service.Dockerfile`, `.github/workflows/ci.yml`                                                            |
| **Affects**      | `.github/workflows/ci.yml` (job `image-scan`), `infra/docker/service.Dockerfile`, `apps/api`, `apps/worker`, MOD-00-OPS-05, MOD-19                                                                                            |

## Context

[TR §13.4] requires container image scanning, and TRX-061 adds a scan of the service image to CI
in MOD-00 with the tool chosen by an ADR. The API and the worker are built from one file,
`infra/docker/service.Dockerfile`; Railway builds it at deploy, so no image exists in a registry
for a scanner to pull. 1MM-RES-01 proposes Trivy (Apache-2.0) and records that a Trivy GitHub
Action tag and a release were compromised in March 2026.

## Decision

1. **Tool.** Trivy, as the release binary downloaded in the job and checked against a sha256
   pinned in the workflow, the way CI pins gitleaks. Never the marketplace action, never a moving
   tag. The version and the hash change together in one reviewed pull request.
2. **What is scanned.** The CI job `image-scan` builds both images (`SERVICE=api`,
   `SERVICE=worker`) from `infra/docker/service.Dockerfile` on every pull request and every push
   to `develop`, and scans each for vulnerabilities in its operating-system packages. The run
   stage holds one bundled file and no lockfile, so the scan sees no application dependency;
   those are covered by `pnpm audit:deps` in the job `verify`. Nothing is
   pushed and the job holds no secret.
3. **What fails.** A high or critical finding that has a fixed version fails the job.
4. **What is listed.** High and critical findings with no fixed version are printed in a second
   step that does not fail.
5. **No ignore list.** There is no `.trivyignore`. An exception, if one is ever needed, is an
   owner decision recorded as a gap with an expiry date.

## Alternatives considered

- **Fail on unfixed findings too** (drop `--ignore-unfixed` in the first step; one flag).
  Stricter, but the runs of 8 Dec 2026 listed 46 (API) and 50 (worker) high findings in
  Debian packages with no published fix; the job could never pass and would be ignored. Analysis.
- Grype: comparable; 1MM-RES-01 names Trivy and nothing in the sources prefers Grype. Analysis.
- The Trivy marketplace action: rejected in 1MM-RES-01 after the March 2026 compromise.
- Scanning at deploy only: a finding would be seen after the image is live. Analysis.
- Scanning the image Railway built: Railway keeps it; CI cannot read it. The CI build uses the
  same file and build arguments, but base images are pulled by tag, so the two builds can differ
  when a tag moves. Analysis.

## Consequences

- A newly published fix for a base-image package turns `develop` red until the image picks the
  fix up. That is the purpose; it also means a pull request can fail for a reason it did not
  cause.
- About one and a half minutes of CI per run (measured: build 70 s, scans 6 s).
- The vulnerability database is downloaded from Trivy's public registry on every run, without
  credentials. If that download fails the job fails; it never passes unscanned.
- Unfixed findings need a person to read the list; nothing enforces it.

## How it is applied

`.github/workflows/ci.yml`, job `image-scan`. THR-67 in 1MM-STD-11 points to it. The first run
(8 Dec 2026) found 8 high findings with a fix in each image, all Debian packages of the base
image; the run stage of the Dockerfile now installs Debian's security updates, which clears them
(GAP-MOD00-67). After that change the scan passes and lists 46 (API) and 50 (worker) high findings with no
published fix and no critical one; they are listed on every run and do not fail it.

## Revisit when

The unfixed list reaches zero (then fail on it too); the service image moves to a registry
(scan the pushed digest); Trivy has another supply-chain incident; or MOD-19 hardening.
