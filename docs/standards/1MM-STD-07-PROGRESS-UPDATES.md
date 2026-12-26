# 1MM-STD-07 · How progress is logged

|              |                                                                                                                                                                                                                                                                                                                |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Document** | 1MM-STD-07                                                                                                                                                                                                                                                                                                     |
| **Status**   | Approved baseline · v1.1 · 10 Dec 2026                                                                                                                                                                                                                                                                         |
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

| Gap id       | Type | Where found                                        | What is missing or conflicting                                                                                                                                                                                           | Proposed resolution                                                                                                                                                                                  | Blocks              |
| ------------ | ---- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| GAP-STD07-01 | REPO | P-1066 (records sweep of LOG-03 §2.1, 26 Dec 2026) | 139 entries name a TRX id and leave its LOG-03 §2.1 row to "the next records sweep", but give no row text, so a sweep cannot add the row without composing it (listed below, with the entry and the agent that wrote it) | Each owning agent writes its own rows, handed out by the coordinator; a sweep never reconstructs a row (coordinator, 26 Dec 2026). From now on an entry that defers a TRX row carries the row itself | None (records only) |

The rows owed under GAP-STD07-01, by the agent whose entry defers them (`TRX-nnn (P-entry)`).
Not owed: TRX-503 (P-0727 records it as unused) and TRX-616 (reserved for a follow-up, P-0842,
never written), both retired and never reused (coordinator, 26 Dec 2026; rows in LOG-03 §2.1); TRX-813 and TRX-814 (P-1037 and P-1038, not merged; their own pull requests carry
the rows):

- `mobile-agent` (82): TRX-448 (P-0668), TRX-494 (P-0714), TRX-495 (P-0715), TRX-496 (P-0716), TRX-497 (P-0717), TRX-498 (P-0718), TRX-499 (P-0719), TRX-506 (P-0728), TRX-510 (P-0732), TRX-511 (P-0733), TRX-524 (P-0747), TRX-525 (P-0748), TRX-526 (P-0749), TRX-527 (P-0750), TRX-528 (P-0751), TRX-531 (P-0754), TRX-553 (P-0778), TRX-554 (P-0779), TRX-555 (P-0780), TRX-558 (P-0783), TRX-559 (P-0784), TRX-560 (P-0785), TRX-574 (P-0799), TRX-575 (P-0800), TRX-581 (P-0806), TRX-585 (P-0810), TRX-586 (P-0811), TRX-587 (P-0812), TRX-588 (P-0813), TRX-589 (P-0814), TRX-590 (P-0815), TRX-591 (P-0816), TRX-592 (P-0817), TRX-596 (P-0821), TRX-598 (P-0824), TRX-610 (P-0836), TRX-614 (P-0840), TRX-615 (P-0841), TRX-634 (P-0860), TRX-635 (P-0861), TRX-637 (P-0863), TRX-640 (P-0865), TRX-642 (P-0867), TRX-643 (P-0868), TRX-644 (P-0869), TRX-648 (P-0873), TRX-653 (P-0878), TRX-654 (P-0879), TRX-655 (P-0880), TRX-656 (P-0881), TRX-658 (P-0883), TRX-659 (P-0884), TRX-673 (P-0898), TRX-674 (P-0899), TRX-683 (P-0908), TRX-684 (P-0909), TRX-685 (P-0910), TRX-690 (P-0915), TRX-692 (P-0915), TRX-699 (P-0924), TRX-703 (P-0928), TRX-706 (P-0931), TRX-709 (P-0934), TRX-716 (P-0941), TRX-720 (P-0945), TRX-721 (P-0946), TRX-722 (P-0947), TRX-723 (P-0948), TRX-726 (P-0951), TRX-728 (P-0953), TRX-739 (P-0964), TRX-743 (P-0968), TRX-744 (P-0969), TRX-746 (P-0971), TRX-747 (P-0972), TRX-748 (P-0973), TRX-749 (P-0974), TRX-756 (P-0981), TRX-771 (P-0996), TRX-772 (P-0997), TRX-780 (P-1004), TRX-787 (P-1011).
- `web-bill-portal` (24): TRX-480 (P-0702), TRX-481 (P-0703), TRX-482 (P-0704), TRX-483 (P-0705), TRX-493 (P-0713), TRX-500 (P-0720), TRX-514 (P-0736), TRX-534 (P-0757), TRX-535 (P-0758), TRX-539 (P-0764), TRX-546 (P-0771), TRX-547 (P-0772), TRX-548 (P-0773), TRX-556 (P-0773), TRX-597 (P-0838), TRX-603 (P-0818), TRX-757 (P-0982), TRX-758 (P-0983), TRX-759 (P-0984), TRX-762 (P-0987), TRX-763 (P-0988), TRX-764 (P-0989), TRX-767 (P-0992), TRX-786 (P-1010).
- `website-agent` (28): TRX-484 (P-0706), TRX-491 (P-0712), TRX-536 (P-0759), TRX-537 (P-0760), TRX-540 (P-0765), TRX-541 (P-0766), TRX-542 (P-0767), TRX-543 (P-0768), TRX-544 (P-0769), TRX-545 (P-0770), TRX-557 (P-0782), TRX-572 (P-0797), TRX-573 (P-0798), TRX-578 (P-0803), TRX-579 (P-0804), TRX-580 (P-0805), TRX-583 (P-0808), TRX-584 (P-0809), TRX-599 (P-0825), TRX-607 (P-0833), TRX-608 (P-0833), TRX-609 (P-0833), TRX-611 (P-0837), TRX-622 (P-0848), TRX-623 (P-0849), TRX-624 (P-0850), TRX-625 (P-0851), TRX-636 (P-0862).
- `admin-client-agent` (5): TRX-501 (P-0722), TRX-512 (P-0734), TRX-515 (P-0737), TRX-641 (P-0866), TRX-707 (P-0889).

The pull-request template does not yet ask for the progress-log entry; that is raised with the
other template changes as GAP-STD08-01 in [1MM-STD-08](1MM-STD-08-CONTRIBUTING.md).

## Change log

| Version | Date        | Change                                                                                                                                                                                                                                                               |
| ------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v1.0    | 24 Nov 2026 | Approved baseline                                                                                                                                                                                                                                                    |
| v1.1    | 10 Dec 2026 | Entries are one file each in `docs/log/entries/` from P-0200; the board is generated from `docs/log/module-states.json` and the entries by `pnpm records:board`, and refreshed by records sweeps; §1, §2 rule 4, §3, §5 item 5, §6 rules 3, 6, 8 and 9, §7 (P-0206). |
