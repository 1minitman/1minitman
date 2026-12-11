# 1MM-STD-07 · How progress is logged

|              |                                                                                                                                                                                                                                                                                                                |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Document** | 1MM-STD-07                                                                                                                                                                                                                                                                                                     |
| **Status**   | Approved baseline · v1.2 · 11 Dec 2026                                                                                                                                                                                                                                                                         |
| **Audience** | Engineers and coding agents                                                                                                                                                                                                                                                                                    |
| **Owner**    | Engineering lead (code owners)                                                                                                                                                                                                                                                                                 |
| **Sources**  | [TR §17.2], [TR §17.3]; repo: `.github/workflows/ci.yml`, `.github/pull_request_template.md`                                                                                                                                                                                                                   |
| **Related**  | [1MM-LOG-01](../1MM-LOG-01-PROGRESS.md), [1MM-STD-02](1MM-STD-02-AGENTIC-OPERATIONS.md), [1MM-STD-06](1MM-STD-06-API-FIRST.md), [1MM-STD-08](1MM-STD-08-CONTRIBUTING.md), [1MM-STD-10](1MM-STD-10-COMMITS-AND-LOCAL-CI.md), [1MM-EXE-00](../execution/1MM-EXE-00-MASTER-PLAN.md), [1MM-INDEX](../1MM-INDEX.md) |

**What this document is for and when to open it.** It defines the progress log,
[docs/1MM-LOG-01-PROGRESS.md](../1MM-LOG-01-PROGRESS.md) with its entry files in
[docs/log/entries/](../log/entries/): the one place that says what has been built, with what
evidence, and what comes next. Open it before you write an entry, before you
change a module's state on the status board, and when you review a pull request that claims a
gate.

## 1. Why there is one log

Every execution part logs a summary of its updates and progress in one file. The log is how the
next engineer or agent learns where the build stands without asking anyone
([1MM-STD-02](1MM-STD-02-AGENTIC-OPERATIONS.md) §10). It has two parts:

1. **The status board**: one row per module, MOD-00 to MOD-19, showing its current state. It is
   generated from [docs/log/module-states.json](../log/module-states.json) and the entries.
2. **The entries**: dated records of work, one file each in
   [docs/log/entries/](../log/entries/); the highest id is the newest.

The log records facts. Plans live in the module plans, decisions in ADRs, rules in standards.

## 2. The status board

The board sits at the top of the log. It has exactly twenty rows, in module order. It is
generated: `pnpm records:board` writes it from
[docs/log/module-states.json](../log/module-states.json), which holds each module's state, the
date it entered it and its open gaps, one entry per module, and from the entries, which give
"Last entry".

| Column     | Content                                                          |
| ---------- | ---------------------------------------------------------------- |
| Module     | Module id and short title, linked to its module plan             |
| State      | One of the states below, written exactly                         |
| Since      | Date the module entered that state                               |
| Last entry | Highest entry id whose heading names the module (derived)        |
| Open gaps  | Count of open gaps that block a task in the module (0 when none) |

### 2.1 States

A module moves forward through these states. The order follows the build order
API → admin → web → mobile ([1MM-STD-06](1MM-STD-06-API-FIRST.md)).

| State            | Meaning                                                                                              | Entered when                                                                        |
| ---------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Not started      | No task of the module has a merged pull request.                                                     | Default.                                                                            |
| API in progress  | Database, API or worker tasks are under way. No client task may start.                               | The first `DB`, `API`, `WRK` or `OPS` task of the module merges.                    |
| API gate passed  | Every check of the module's API gate (module plan §8) is green and recorded. Client tasks may start. | A gate entry (section 5) is merged with a code owner's approval.                    |
| Admin            | Admin tasks are under way or done; web and mobile have not all finished.                             | The first `ADM` task merges.                                                        |
| Web              | Website or billing web app tasks are under way.                                                      | The first `WEB` task merges and every `ADM` task of the module is merged.           |
| Mobile           | Mobile tasks are under way.                                                                          | The first `MOB` task merges and every `ADM` and `WEB` task of the module is merged. |
| Exit gate passed | Every item of the module's exit gate (module plan §10) is ticked and recorded.                       | A gate entry is merged with a code owner's approval.                                |

Rules for the board:

1. A module skips a client state it has no tasks for. A module with no admin, web or mobile tasks
   goes from "API gate passed" to "Exit gate passed".
2. The state shows the furthest stage reached in order. If a module's plan schedules a slice out
   of order (an early delivery slice, or a staged task such as the second stage of the admin
   shell), the state does not change for the slice: the entry records it.
3. The board never moves backwards silently. If a passed gate is found to be broken, the module
   returns to the earlier state with a correction entry (section 6) that says why.
4. The board is generated, never edited by hand. A change of state, date or open-gap count is
   made to the module's entry in `docs/log/module-states.json`, in the same pull request as the
   entry that justifies it. The board catches up at the next records sweep: a pull request from a
   branch named `records-sweep-…` that runs `pnpm records:board` and changes nothing else.
   Between sweeps the board may lag behind the entries; `pnpm check:repo` makes sure it never
   names an entry that does not exist, and on a sweep branch that it is current.
5. Only a code owner's approving review turns a gate state. An agent proposes the change; it
   never treats its own proposal as passed ([1MM-STD-02](1MM-STD-02-AGENTIC-OPERATIONS.md) §13).

## 3. The entry format

Each entry is its own file, `docs/log/entries/P-nnnn.md`, named by its id and holding one
level-3 heading and its table, in this form. Entries before P-0200 stay in the archives,
unchanged.

```markdown
### P-0007 · 2026-12-02 · MOD-03 · OTP request and verify endpoints

| Field         | Value                                                                              |
| ------------- | ---------------------------------------------------------------------------------- |
| Date          | 2 Dec 2026                                                                         |
| Module, tasks | MOD-03 · MOD-03-API-02, MOD-03-DB-01                                               |
| Author        | Role or GitHub handle; "agent, reviewed by <handle>" for agent work                |
| What changed  | Two or three plain sentences or a short list: what now exists that did not before. |
| Evidence      | PR #nn (merged / open), commit, CI run result, test counts, local check results    |
| Gate status   | None / API gate: 6 of 9 checks green / API gate passed / Exit gate passed          |
| Gaps          | Raised: GAP-MOD03-04 (SCHEMA). Closed: GAP-MOD03-01 (extension id). Or "None".     |
| Next step     | The next task id, the branch, and anything the next person must know.              |
```

| Field         | Rule                                                                                                                                                                                                                                |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entry id      | `P-` and a four-digit number, one higher than the newest entry. Never reused. If two pull requests take the same id, the one merged second takes the next number before it merges.                                                  |
| Heading       | Entry id · ISO date · module id (or `REPO` for repository-wide work, `DOCS` for documentation-only work) · a short title.                                                                                                           |
| Date          | The date the work was done, not the date it merged.                                                                                                                                                                                 |
| Module, tasks | Task ids exactly as in the module plan §8. Work with no task id is not logged as module work: add the task to the plan first ([1MM-STD-02](1MM-STD-02-AGENTIC-OPERATIONS.md) §5).                                                   |
| Author        | A role or a GitHub handle. No personal e-mail addresses.                                                                                                                                                                            |
| What changed  | What is true now. Past tense or present tense, never future.                                                                                                                                                                        |
| Evidence      | Something a reader can check: a pull request number, a commit hash, the result of the `verify` job, test counts as the runner printed them, the local commands run and their result. "Not run" is written when a check was not run. |
| Gate status   | Which gate checks are green, by their number in the module plan, or "None" when the entry does not concern a gate.                                                                                                                  |
| Gaps          | Every gap raised or closed in the session, by id and type. A closed gap names its resolution.                                                                                                                                       |
| Next step     | One concrete step. This field is the hand-off: the next session starts from it.                                                                                                                                                     |

Keep an entry short. It summarises; the pull request holds the detail.

## 4. Who writes entries, and when

| Moment                                                   | Who writes                              | What the entry must contain                                                                       |
| -------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------- |
| End of every working session that changed the repository | The engineer or agent who did the work  | The full entry. A session that changed nothing writes no entry.                                   |
| A task's pull request is opened                          | The author                              | The entry travels in the pull request, with "PR #nn (open)". It is not rewritten after the merge. |
| The API gate of a module                                 | The contributor who ran the gate checks | A gate entry (section 5). A code owner confirms by approving the pull request.                    |
| The exit gate of a module                                | The contributor who ran the checklist   | A gate entry (section 5). A code owner confirms.                                                  |
| A gap is raised or closed outside a working session      | Whoever raised or closed it             | A short entry with the "Gaps" field filled.                                                       |
| A release to `production`                                | The code owner who merged it            | The release pull request number, what it contained, and the result of post-release checks.        |
| A hand-off                                               | The outgoing contributor                | "Next step" with task id, branch, pull request, what is done and what is left.                    |
| A correction                                             | Whoever found the error                 | A correction entry (section 6).                                                                   |

An entry for work on a branch is committed on that branch and reaches `develop` with the work.
There is no separate "log-only" pull request for work that has its own pull request.

## 5. Gate entries

A gate entry is an ordinary entry whose "Gate status" claims a gate. In addition it must:

1. List every check of the gate by its number in the module plan (§8 for the API gate, §10 for
   the exit gate), each with its evidence.
2. Name the environment the checks ran on.
3. State the commit the checks ran against.
4. List every open gap of the module and why it does not block the gate.
5. Change the module's entry in `docs/log/module-states.json` in the same pull request.

A gate with one red or unrun check is not passed. The entry may still be written, with the state
unchanged and the red check named.

## 6. Rules

1. **Append-only.** A merged entry is never edited or deleted, apart from fixing a broken link
   or a typing error that changes no fact.
2. **Corrections are new entries.** If an entry was wrong, add an entry titled
   "Correction to P-nnnn" that states what was wrong and what is true.
3. **One file per entry.** A new entry is a new file named by its id. A pull request never edits
   another entry's file, and never the board.
4. **Facts, not intentions.** "Built", "merged", "failed", "not run". Never "will", "plan to",
   "should be". The only forward-looking field is "Next step".
5. **Evidence or it is not logged.** A claim with nothing to check is rewritten or removed at
   review.
6. **Never another contributor's entry file.** Entry files do not conflict. On a conflict in
   1MM-LOG-01, take `develop`'s text ([1MM-STD-02](1MM-STD-02-AGENTIC-OPERATIONS.md) §11).
7. **Nothing private.** No secrets, no real member data, no personal contact details, no content
   from the private spec pack beyond cited facts, no business figures.
8. **One log.** 1MM-LOG-01 and its entry files. No per-module or per-agent progress files. Module plans record changes of plan in
   their own change logs; they do not record progress.
9. **Size.** Entry files are not archived. The archives of entries before P-0200 (1MM-LOG-05 to
   1MM-LOG-08) stay as they are, linked from the log and from [1MM-INDEX](../1MM-INDEX.md).
10. **Change-log and extension rows are files** (§6.1). A pull request never edits a generated
    table.

### 6.1 Rows as files

The change logs of the execution plans (`docs/execution/1MM-EXE-*.md`, except the frozen
1MM-EXE-MOD-00-ARCHIVE) and of [1MM-LOG-03](../1MM-LOG-03-TECHNICAL-REFERENCE-EXTENSIONS.md), and
LOG-03's register of extensions after the baseline (section 2.1), are generated from one file per
row under `docs/log/rows/` (P-0359, owner-approved 11 Dec 2026), the way the board is generated
from the entry files. Parallel pull requests then never edit the same table line.

| Table               | Row file                                                 | What a pull request writes                                      |
| ------------------- | -------------------------------------------------------- | --------------------------------------------------------------- |
| A plan's change log | `docs/log/rows/plans/<MOD-nn or EXE-nn>/<P-nnnn>[-n].md` | `version: next`, `---`, then the row with `next` as its version |
| LOG-03 section 2.1  | `docs/log/rows/log03/trx/TRX-nnn.md`                     | `---`, then the row (shown at once, in TRX order)               |
| LOG-03's change log | `docs/log/rows/log03/changes/<P-nnnn>[-n].md`            | `version: next`, `---`, then the row with `next` as its version |

- **Numbering.** The records sweep runs `pnpm records:stamp`: each `next` row gets the next version
  of its table and a `seq:` (its position), in the order the rows merged, and each stamped plan's
  **Status** names its newest version. Plan and LOG-03 version numbers are therefore no longer
  handed out; P-, TRX-, gap and migration numbers still come from the coordinator. Stamped files
  are records: the sweep edits them, and no one else does. A row whose text names another plan's
  version names it as it stands on `develop` when written.
- **Generation.** `pnpm records:tables` writes every table between its `rows:start` and
  `rows:end` markers, rows exactly as their files hold them (Prettier leaves them alone, so a row
  never changes when another lands). A `next` row is not shown until stamped.
- **Checks.** `pnpm check:repo` fails when a row file is malformed, when a table is not what its
  files give (someone edited the table), on a reused `seq:` or version, or, on a `records-sweep-*`
  branch, while a `next` row is left.
- **Pull requests opened before rows were files** run `pnpm records:rows-split P-nnnn` on their
  own entries once: their "Plan change-log row" and "LOG-03 rows" sections become row files, and
  the sections leave the entry.

## 7. How a reviewer uses the log

A reviewer of a pull request checks that:

- the entry file exists, is named by its id and uses the form in section 3 (`pnpm check:repo`
  checks the form);
- every claim in "What changed" is visible in the diff;
- the evidence can be checked and matches the `verify` job;
- a change to `docs/log/module-states.json` is justified by the entry and, for a gate, by
  section 5;
- gaps named in the entry exist as rows in their documents.

## 8. Gaps raised

Dispositions are recorded in [1MM-LOG-03](../1MM-LOG-03-TECHNICAL-REFERENCE-EXTENSIONS.md)
(Technical Reference and schema), [1MM-LOG-02](../1MM-LOG-02-UI-UPDATES.md) (UI) and
[1MM-LOG-04](../1MM-LOG-04-OPEN-DECISIONS-AND-FOLLOW-UPS.md) (owner decisions and repository
follow-ups).

None. The pull-request template does not yet ask for the progress-log entry; that is raised with
the other template changes as GAP-STD08-01 in [1MM-STD-08](1MM-STD-08-CONTRIBUTING.md).

## Change log

| Version | Date        | Change                                                                                                                                                                                                                                                                                       |
| ------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v1.0    | 24 Nov 2026 | Approved baseline                                                                                                                                                                                                                                                                            |
| v1.1    | 10 Dec 2026 | Entries are one file each in `docs/log/entries/` from P-0200; the board is generated from `docs/log/module-states.json` and the entries by `pnpm records:board`, and refreshed by records sweeps; §1, §2 rule 4, §3, §5 item 5, §6 rules 3, 6, 8 and 9, §7 (P-0206).                         |
| v1.2    | 11 Dec 2026 | §6 rule 10 and §6.1: plan and 1MM-LOG-03 change-log rows and LOG-03 section 2.1 rows are one file each under `docs/log/rows/`, generated into their tables and numbered by the records sweep; plan and LOG-03 version numbers are no longer handed out (P-0359, owner-approved 11 Dec 2026). |
