# 1MM-ADR-0086 · App download size: bundletool as a checksum-pinned jar in CI

|                  |                                                                                                                                                                                                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Status**       | Accepted                                                                                                                                                                                                                                                                         |
| **Date decided** | 8 Dec 2026                                                                                                                                                                                                                                                                       |
| **Decided by**   | The tool: the owner, 8 Dec 2026, answering the question of GAP-MOD00-68 ("yes, add the bundletool CI job": downloaded in CI only, version and sha256 pinned). What is measured and what fails: the coordinator, the same day, under the owner's delegation of project decisions. |
| **Sources**      | [TR §15.1], 1MM-STD-01 §4.2, 1MM-STD-03 §9.1, GAP-MOD00-68, GAP-STD01-07, 1MM-ADR-0085, `apps/mobile/eas.json`, `.github/workflows/mobile-health.yml`, `apps/mobile/scripts/check-app-size.mjs`                                                                                  |
| **Affects**      | `.github/workflows/mobile-health.yml` (job `app-size`), `apps/mobile/scripts/check-app-size.mjs`, `budgets.json` (`app`), MOD-00-OPS-05, MOD-19                                                                                                                                  |

## Context

The member app's download must stay under 30 MB ([TR §15.1], 1MM-STD-01 §4.2). A phone does not
download the build file: the store makes a set of split APKs from the app bundle and sends each
phone the files every phone needs plus those for its own processor, screen density and language.
Until now the CI job `app-size` estimated that download from a release APK by compressing each
file itself (P-0080). The estimate depends on the compressor inside Node (P-0097) and was never
compared with the store's own figure. Google's `bundletool` makes the same split APKs the store
does and reports their size, but it is a new tool downloaded and run in CI, which needed the
owner's answer (GAP-MOD00-68).

## Decision

1. **Tool.** `bundletool` 1.18.3, the release jar from Google's GitHub repository
   (`google/bundletool`), downloaded in the job and checked against a sha256 pinned in the
   workflow before it is run, as Trivy (1MM-ADR-0085) and gitleaks are. Never an action, never a
   moving tag, never on a developer's machine by this decision. The version and the hash change
   together in one reviewed pull request.
2. **What is measured.** The job builds the release bundle (`bundleRelease`) with all four
   processor types, makes the split APKs from it (`build-apks --mode=default`), and reads
   `get-size total --dimensions=ABI`: for each processor type, the largest download any phone of
   that type gets.
3. **What fails.** The largest download of either ARM type (`arm64-v8a`, `armeabi-v7a`, the types
   phones have) at 30 MB or more. The x86 types are for emulators and are not held to the budget.
4. **What is recorded, not failed.** The universal APK `bundletool` makes from the same bundle
   (`--mode=universal`), which stands in for the `preview` build: EAS makes that file and cannot
   run in CI. Its file size, and the old estimate made from it, are printed and written to the job
   summary, so the estimate can be compared with `bundletool`'s figure on every run.
5. **iOS.** Not measured. It slots in as its own section of `budgets.json` (`app.ios`) and its
   own measuring step once a signed build exists (the Expo token and the store account).

## Alternatives considered

- **Keep the estimate as the gate.** No new tool, but the figure is ours, not the store's, and
  moves with the Node version (P-0097). Rejected by the owner's answer.
- **Hold the budget on the build file.** The universal file is about 115 MB with every processor
  type and uncompressed libraries; it would fail from the first build while no phone downloads
  it. Rejected (GAP-MOD00-68 (b)).
- **Run `bundletool` on developers' machines too.** It would put the same downloaded tool on every
  machine; the owner's answer was for CI only. The estimate stays for local use, labelled as one.
- **A marketplace action that wraps `bundletool`.** A third party's moving code between the job
  and Google's release; rejected for the same reason as for Trivy.

## Consequences

- The job builds a bundle where it built an APK, with two more processor types. It still runs
  only when the app changes, weekly, and by hand.
- The jar is fetched from GitHub on every run, without credentials. If the download or the hash
  check fails, the job fails; it never passes unmeasured.
- The split and universal APKs are **not signed**: the runner has no debug keystore and the job
  passes none, so `bundletool` warns that they are not installable. Signing does not change what
  is measured, and nothing is installed or leaves the run.
- The job took 32 minutes on its first run (the bundle build 30.5 of them), against 15 to 17
  minutes for the APK build it replaces; the time limit goes from 45 to 60 minutes.
- Whether `app-size` becomes a required check on `develop` is the owner's decision, not this one.

## How it is applied

`.github/workflows/mobile-health.yml`, job `app-size`; `pnpm --filter @1minitman/mobile check:size
-- --sizes <csv> --apk <universal apk>` reads `bundletool`'s table and records the universal APK.
Without `--sizes` the script holds the budget on its estimate, as before, for a machine without
`bundletool` (`docs/USAGE.md`).

## First run

8 Dec 2026, pull request #127: `bundletool`'s largest download is 15.9 MB for `arm64-v8a` and
14.7 MB for `armeabi-v7a` (15,867,310 and 14,731,090 bytes); the universal APK is 115.1 MB as a
file. The estimate made from that APK reads 16.6 MB and 15.3 MB: it overstates the download by
about 0.6 to 0.7 MB, so it errs on the safe side.

## Revisit when

`bundletool` has a new release the job needs, or a supply-chain incident; the first signed iOS
build (add its measurement); the store's reported download is seen to differ from `bundletool`'s
figure; or MOD-19 performance work.
