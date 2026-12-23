---
name: test-gaps
description: Use when a coverage gap, a surviving mutant, a mutation timeout, or an equivalent registration has to be resolved, or when setting mutation floors, so that each gap gets a test, a deletion, a categorized exception, or a stop, judged by one rule set instead of by the session handling it
---

# Test gaps

Resolve a gap signal — an uncovered line, a surviving mutant, a mutation timeout — the same way every time. The rules this applies live in [docs/testing.md](../../../docs/testing.md#test-gaps) and [tests/mutation.md](../../../tests/mutation.md); this skill is the order of work and the evidence each step leaves.

## When to use

Use when a coverage report, `npm run coverage:gaps`, or a mutation ledger lists a gap you must close; when you are about to register an equivalent mutant or a floor exception; when a mutation run reports timeouts; or when you set or raise mutation floors. Use [failure-triage](../failure-triage/SKILL.md) instead when a check fails without an explanation in the diff.

## How

1. **Start from a ledger, not memory.** Name the ledger run id (`.dsh-cowork/mutation/<run-id>.json`) or the coverage report you work from. Run every pass through `npm run test:mutation` with repository flags (`--files`, `--concurrency`, `--base`); a script under `/tmp` cannot produce evidence. Before a heavy run, check `/tmp/dsh-cowork-heavy.lock`; wait for it, never delete it.
2. **Let the run recheck timeouts.** Do not pass `--no-recheck` for a run whose ledger will set floors or close a stage. A timeout that remains after the recheck is a hang the tests detect; a survivor that the recheck reveals joins the list below.
3. **Take each survivor in order and stop at the first step that holds:**
   - write a test that asserts owned behavior, apply the mutant by hand, run only that test, and record the failing command;
   - delete code you can prove never runs, without changing behavior;
   - register an equivalent only under a category in [tests/mutation.md](../../../tests/mutation.md#等价判定), with a `reason` that names the value domain, the guarding `file:line`, or the proving type;
   - record test debt (`floorExceptions` kind `test-debt`) with an `exitWhen` when the gap is real and stays;
   - stop and report when the mutant exposes a behavior defect.
4. **Refuse the shortcuts.** Crash-only, race-only, platform-dependent, error-text-only, or hard-fixture differences are never equivalent. Leave `reviewedBy` to the independent reviewer named in the task, not to your own session.
5. **Set floors from the final ledger.** On the final head, run the full target scope, then `npm run test:mutation -- --floors-from <ledger>`; read every `RAISE` and `KEEP` line, then repeat with `--write`. A `KEEP` line is a lower measurement: investigate it, or write a `floorExceptions` entry whose `measurement-noise` reason cites the recheck run id.
6. **Report the counts.** State survivors handled per step, equivalent registrations added by category, remaining `unclassified` registrations, timeouts left after the recheck, and the ledger run ids behind each number.

## Verification

- The final full-scope ledger at the reviewed head has `survived = 0`, and `summary.rechecked` equals the first-pass timeout count.
- `npm run check:repo-rules` passes after `--floors-from --write`; `git diff tools/mutation-baseline.json` shows only raised or new floors unless a matching `floorExceptions` entry exists.
- Every new test was seen failing against its mutant; the command is in the commit message or report.
- Every new equivalent entry has a category other than `unclassified` and a reason that meets its category's condition.

## Anti-patterns

- Registering an equivalent because the fixture is hard to build.
- Counting a first-pass timeout as killed, or setting floors from a `--no-recheck` or changed-line ledger.
- Deleting or bypassing the heavy lock, or replacing repository commands with private scripts.
- Writing your own session name into `reviewedBy`.
- Weakening an assertion or a floor to turn a gate green.
