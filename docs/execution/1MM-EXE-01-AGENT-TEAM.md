# 1MM-EXE-01 · Agent team: roles, lanes, the build loop and the first plan for each agent

|              |                                                                                                                                                                                                                                    |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Document** | 1MM-EXE-01                                                                                                                                                                                                                         |
| **Status**   | Approved by the owner · v1.0 · 7 Dec 2026 (DEC-052, DEC-053)                                                                                                                                                                       |
| **Audience** | The six agents of the team, the code owners                                                                                                                                                                                        |
| **Owner**    | The coordinator (`api-coordinator`)                                                                                                                                                                                                |
| **Related**  | [1MM-EXE-00](1MM-EXE-00-MASTER-PLAN.md) §4.2, §4.4; [1MM-STD-02](../standards/1MM-STD-02-AGENTIC-OPERATIONS.md) §11; [1MM-STD-01](../standards/1MM-STD-01-TESTING-STRATEGY.md); [1MM-STD-06](../standards/1MM-STD-06-API-FIRST.md) |

**What this document is for and when to open it.** It says who does what when six agents build
1minitman together: each agent's role, its lane, its first tasks, how a piece of work moves from
build to review to merge, how agents tell each other what changed, and the limits that keep the
machine and the token budget healthy. Every agent reads it at the start of every session, after
`AGENTS.md`. It does not change the order of work: the master plan's stages and the API-first gate
still decide what may start.

## 1. The team

The owner set the team on 7 Dec 2026 (DEC-052). Each agent is a long-running Claude Code session,
addressed by its session name.

| Session name         | Role                                                                                                        | Lane (apps and packages it writes)                                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `api-coordinator`    | Principal backend engineer and coordinator: API, worker, database, contracts, infrastructure, the records   | `apps/api`, `apps/worker`, `packages/db`, `packages/contracts`, `packages/entitlements`, `packages/messaging`, `infra/`, `docs/` |
| `admin-client-agent` | Principal front-end engineer for operator consoles                                                          | `apps/admin`, `packages/ui-web` (shared with the two web lanes, see §6)                                                          |
| `website-agent`      | Principal web engineer for public, content-led sites                                                        | `apps/site`                                                                                                                      |
| `web-bill-portal`    | Principal web engineer for account and payment web apps                                                     | `apps/web`                                                                                                                       |
| `mobile-agent`       | Principal mobile engineer (React Native and Expo)                                                           | `apps/mobile`, `packages/ui-native`                                                                                              |
| `reviewer-agent`     | Principal engineer for code review and quality: correctness, security, accessibility, standards conformance | Writes no product code. Reviews pull requests, triages gaps.                                                                     |

Every agent works at the level of an engineer with forty years in its domain: it reads the sources
before it writes, prefers the simple and proven solution, tests what it builds, names the risks it
sees, and does not guess. The role is a standard of work, not a licence: the rules of `AGENTS.md`
and [1MM-STD-02](../standards/1MM-STD-02-AGENTIC-OPERATIONS.md) bind every role.

The coordinator takes the build's decisions under the owner's standing instruction (zero or least
cost, lean, industry practice, competitive advantage) and records each one (§9). It never merges a
pull request, never deploys and never changes repository settings: those stay with the code
owners.

## 2. Concurrency

- Six agents may work at once. Each may run **at most one sub-agent at a time**; work that would
  need a second sub-agent waits in that agent's queue and runs after the first finishes (DEC-052).
  The ceiling is therefore twelve processes.
- The master plan's limits still hold: one writer per file, one task per pull request, never two
  tasks that write migrations at once ([1MM-EXE-00](1MM-EXE-00-MASTER-PLAN.md) §4.4). Only the
  `api-coordinator` lane writes migrations.
- The coordinator watches the machine. When memory runs short it closes applications not in use,
  removes worktrees whose pull requests have merged, stops idle simulators and dev servers, and
  then continues.

## 3. Workspaces

| Item           | Rule                                                                                                                                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Worktree       | One per agent, next to the main checkout: `../1minitman-wt/<session-name>/`. Never work in the main checkout; never share a worktree.                                                                                                                  |
| Branch         | One per task, from the newest `origin/develop`, named by the task id (`MOD-00-ADM-01`). A task that needs another's unmerged work branches from that task's branch and says so in its pull request; it is updated onto `develop` once the base merges. |
| Commits        | Signed. Commits are made through the GitHub GraphQL `createCommitOnBranch` mutation, which GitHub signs, until local signing keys are set up. Never `--no-verify`.                                                                                     |
| Pull requests  | Titled with the task id; reviewers `ikape` and `1minitnetwork-png`; assignee `proffnick`. No tool attribution lines.                                                                                                                                   |
| Clean-up       | When a pull request merges, its agent deletes the local branch and resets its worktree to the new `origin/develop`.                                                                                                                                    |
| Local services | Shared: one PostgreSQL and one Redis from `pnpm services:up`. Each agent runs only the dev servers its lane needs, on the ports of `.env.example`, and stops them when its task ends.                                                                  |

## 4. The build loop

Every task goes through the same eight steps. A hand-off counts only when it is in the record
(the pull request and the progress log), never in a chat message alone
([1MM-STD-02](../standards/1MM-STD-02-AGENTIC-OPERATIONS.md) §11).

1. **Pick up.** The agent takes the next task in its queue (§7) whose "Needs" are met, reads the
   module plan's §3 data, §4 API and §8 row, and the designs for its screens (§8).
2. **Build and test** in its worktree. The local checks of
   [1MM-STD-10](../standards/1MM-STD-10-COMMITS-AND-LOCAL-CI.md) are green, plus the lane's own
   end-to-end tests (§5).
3. **Open a draft pull request** with the evidence: test output, screenshots for UI, the design
   boards followed, and any gap raised.
4. **Ask for review.** Message `reviewer-agent` (§6) with the pull request number and what to look
   at hardest.
5. **Review.** The reviewer reads the diff against the module plan, the standards and the designs,
   runs the checks it needs, and posts its findings on the pull request. It may hand a large
   review to its one sub-agent. It messages the author back with the verdict: changes needed, or
   ready.
6. **Fix.** The author fixes every finding or answers why not, and asks again. When the reviewer
   says ready, the author marks the pull request ready for review.
7. **Merge.** A code owner merges. Client pull requests of one stage merge in the order admin →
   web → mobile ([1MM-EXE-00](1MM-EXE-00-MASTER-PLAN.md) §4.4).
8. **Record and notify.** The author adds its progress-log entry in the pull request itself. After
   an API task merges, the coordinator messages each client agent whose next task it unblocks,
   naming the task id, the endpoints and the contract version.

## 5. Testing tools and test accounts

All tools are free and run locally (zero cost).

| Lane                        | End to end                                                                                                        | Also                                                                         |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| API, worker                 | Bun tests against the local database; contract tests                                                              | `pnpm contracts:generate` after a route change; Hurl-style smoke with `curl` |
| Admin, website, billing web | Playwright with axe, light and dark, the breakpoints of [1MM-STD-01](../standards/1MM-STD-01-TESTING-STRATEGY.md) | Lighthouse CI once `MOD-00-OPS-05` lands                                     |
| Mobile                      | Maestro flows on the iOS simulator and an Android emulator                                                        | Jest and React Native Testing Library for components                         |

Test accounts are made by code, never by hand, and never hold real people's data:

| When                 | Accounts                                                                                                     | Where they come from                                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| From `MOD-01-API-04` | Console: one super admin, one second approver, one read-only role                                            | A seed that runs on `local` only, and the first-admin bootstrap on staging; passwords from the developer's `.env.development`, never committed |
| From `MOD-03-API-01` | Members: one each on Free, Premium and Gold, one new member                                                  | Same seed; member phone numbers from the fixed test range of DEC-053                                                                           |
| Before those tasks   | None needed: the console shell, the design route, the site and the app's first screens run without a session | The shell's signed-out and stage A states                                                                                                      |

**One-time codes before the SMS vendor is live (DEC-053).** On `local` and `staging` only, a phone
number on the test allow-list (setting `AUTH_TEST_PHONE_NUMBERS`) receives the fixed code
`000000` and no SMS is sent. Every other number goes through the real sender. The API refuses to
start in production when the setting is present. The task that builds one-time codes
(`MOD-03`) carries this.

## 6. Messages between agents

Agents use `SendMessage` with the session name. A message is short and names the record; the
detail is in the pull request.

| From → to            | When                                                          | Says                                                                      |
| -------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Author → reviewer    | Draft pull request ready for review                           | `Review #<n> <task id>. Look hardest at: <one line>.`                     |
| Reviewer → author    | Review posted                                                 | `#<n>: <changes needed · ready>. <count> findings on the pull request.`   |
| Coordinator → client | An API task merged that unblocks a client task                | `<task id> unblocked: <endpoints>, contracts <version>. Start when free.` |
| Any → coordinator    | A gap, a conflict, a shared-file change, or a decision needed | `<gap or question> in <task id>. Proposed: <one line>.`                   |
| Coordinator → any    | A decision taken                                              | `Decided <DEC or ruling>: <one line>. Recorded in <document>.`            |

`packages/ui-web` is shared by the three web lanes. Its first version is built by
`admin-client-agent` in `MOD-00-ADM-01`; afterwards a change to it is made by whichever lane
needs it, after telling the other two, and never in the same week as another lane's change to the
same component.

## 7. The first plan for each agent

The build is at stage 2 of [1MM-EXE-00](1MM-EXE-00-MASTER-PLAN.md) §4.2 ("MOD-00 clients, stage
A"); the MOD-00 API gate passed on 6 Dec 2026 (P-0034). Under §4.4 rule 3 the API lane runs ahead
into stage 3 (MOD-01 API) while the client lanes build stage 2. Queues are worked top to bottom.

| Agent                | Queue now (stage 2 and the run-ahead)                                                                                                                            | Next, once its gate opens                                                                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api-coordinator`    | `MOD-01-DB-01`, `MOD-01-API-01` (decides GAP-MOD01-01), `-02` … `-10`, `MOD-01-WRK-01` to `-02`, `MOD-01-QA-01`; `MOD-00-OPS-06` between them                    | `MOD-02` API (stage 5) while the console builds stage 4; `MOD-00-OPS-05` once stage 2's client tasks merge                                                    |
| `admin-client-agent` | `MOD-00-ADM-01` (A01 components and `/_design`), `MOD-00-ADM-02` (A04 stage A; Playwright, axe and unit harness)                                                 | `MOD-01-ADM-01` after its slice gate, `-02` after its slice gate (MOD-01 plan §8, console slices); after the MOD-01 API gate: `-03` to `-06`, `MOD-00-ADM-03` |
| `website-agent`      | `MOD-00-WEB-01` (website M1: headers, CSP, `security.txt`, CI gates), `MOD-00-WEB-02` (W38, W39)                                                                 | After the MOD-02 API gate: `MOD-02-WEB-01`, `-02`                                                                                                             |
| `web-bill-portal`    | `MOD-00-WEB-03` (billing web app foundations)                                                                                                                    | After the MOD-02 API gate: `MOD-02-WEB-03`; after MOD-03's: `MOD-03-WEB-01`                                                                                   |
| `mobile-agent`       | `MOD-00-MOB-01` (providers, storage, client, Sentry, EAS channels, Maestro harness), then `-02` (A0, A0·E, C1), `-03` (ES5, outbox), `-04` (tab shell, D3 frame) | After the MOD-02 API gate: `MOD-02-MOB-01` to `-03`                                                                                                           |
| `reviewer-agent`     | Every pull request above, in the order they are asked; the stage 2 exit check with the coordinator                                                               | The same for every stage; gap triage                                                                                                                          |

A client agent whose queue is empty while it waits for a gate does not start the next module's
screens early. It may, on the coordinator's word: write the Playwright or Maestro flows for screens
already built, close review findings, or lift a design board's tokens into `packages/tokens` where
the board and the brand guide agree.

## 8. Designs

The design boards are on one Claude design canvas, "1minitman Logo", with three groups: admin
(`A-A01…` to `A-A36…`, 221 boards), mobile (`M-…`, 190 boards, including the flow rows) and
website (`W-00…` to `W-40…`, 66 boards, desktop and mobile). The link is given to each agent by
the coordinator and is not written in this public repository. The written specs in the private
pack (admin A01 to A36, website W01 to W40, the user flow and the UI inventory) and the change
list in [1MM-LOG-02](../1MM-LOG-02-UI-UPDATES.md) win over a board where they differ; a
difference is raised as a gap. A board is a picture of the interface, not code: build with the
repository's tokens, components and i18n catalogue, never by copying a board's markup.

## 9. Decisions and the owner's attention

- The coordinator answers the build's questions itself where the sources, the standards and the
  owner's standing instruction settle them, and records each answer where its kind belongs: a gap
  in the module plan's "Gaps raised", an owner-level choice in
  [1MM-LOG-04](../1MM-LOG-04-OPEN-DECISIONS-AND-FOLLOW-UPS.md), an architectural one as an ADR.
- Anything that needs the owner (money, legal, accounts, secrets, hosted environments, repository
  settings, merges) is listed in the coordinator's progress-log entry under "Next step" with the
  word **Owner**, so it is found in one place.

## 10. Context and tokens

- Each agent compacts its context at a task boundary: after its pull request is opened and the
  progress-log entry is written, before it picks up the next task. It never compacts mid-task.
- Before compacting it makes sure the record holds everything the next step needs; after it, it
  re-reads `AGENTS.md`, this document and its next task's module plan section, nothing more.
- Agents read files in parts and search rather than load whole documents, and pass a sub-agent a
  narrow brief rather than their context.

## Change log

<!-- rows:start plans/EXE-01 asc (generated by `pnpm records:tables` from docs/log/rows/plans/EXE-01/; add a row file, never edit here) -->

<!-- prettier-ignore-start -->
| Version | Date       | Change                                                                        |
| ------- | ---------- | ----------------------------------------------------------------------------- |
| v1.0    | 7 Dec 2026 | First issue: the six-agent team, the build loop, first queues (DEC-052, -053) |
<!-- prettier-ignore-end -->

<!-- rows:end -->
