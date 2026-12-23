# Verification contract

How a product promise becomes verified evidence: the invariant catalog, its environments, release evidence, recon dispositions, and transcript snapshots. The testing strategy that selects these lanes is [docs/testing.md](../docs/testing.md).

## Catalog

Promises live in the [invariant catalog](acceptance/invariants.json): severity, owner, journeys, `reach`, checks, controls, reproductions. [journeys.json](acceptance/journeys.json) maps each user path to its source globs; every `src/**` file belongs to one, every e2e scenario declares its journeys, and a `core: true` journey needs keyless `default` evidence. [verify-invariants.mjs](../tools/verify-invariants.mjs), run by `npm run check:repo-rules`, applies [invariant-catalog.mjs](../tools/invariant-catalog.mjs): two-way links, unique ids, source coverage, evidence-computed status, decisions, and `## Invariant impact` (mandatory from 2026-12-01); `npm run check:rules-self-test` proves a counterexample per rule. `holds` needs every check passing with a passed control; `violated` needs a live reproduction. Controls: `mutation` for unit/seam, lane `fault` for keyless/browser/live, `budget-fixture` for budget.

## Environments

[environments.json](acceptance/environments.json) registers each environment: `fidelity` (`default`, `variant`, `test-only`), a `reason` unless default, and its fixture factory. `holds` needs a passing check at default fidelity; variant or test-only evidence cannot carry a promise alone.

## Release evidence

[release.json](acceptance/evidence/release.json) is the only release evidence source. `npm run evidence:record` is a locked alias of `npm run gates -- record`: one run id on a clean worktree, a release-mode build, both host roles, and one `.dsh-cowork/lanes/<runId>/<gate-id>.json` per channel; `npm run evidence:compose -- --run <runId>` refuses a missing, failed, or identically mismatched lane and rebuilds the report from those results. `npm run evidence:verify` binds it to HEAD, the diff, the `tests/e2e` catalog, and the tarball, rejecting later changes outside evidence-only paths (`docs/`, `.agents/notes/`, `tests/acceptance/evidence/`). `npm run release:verify` then applies the severity gate: `critical`/`high` must hold, `medium`/`low` need an owner and a `nextAction` or KI, and every blocking lane needs a recorded zero-exit command. It consumes committed evidence rather than rerunning lanes: release CI has no provider key or Chromium.

`release:verify` fails on stale evidence (it runs `evidence:verify` first), an absent blocking lane, or a critical/high invariant that does not hold. It never re-records evidence or retries a failed lane. Lane results exist only for successful runs.

## Recon findings and invariant delta

Every H/L finding in `docs/plan/*/handoff/*_RECON.md` needs exactly one home: an invariant `sources` entry or a reason-bearing row in [dispositions.json](acceptance/dispositions.json) (`known-issue`, `deferred`, `no-defect`, `host-boundary`). `npm run check:repo-rules` rejects unmapped, duplicate, and dangling findings and KIs. `npm run check:invariant-delta -- --base <ref>` compares affected invariants (record change, journey path, or evidence file) with the merge base and rejects a lost passing check, a dropped evidence reference without an owning-lane change, a `holds` regression, or a removed invariant; unaffected reds stay report-only.

## Transcripts

A `transcript:<suite>#<claim>` check resolves only to [suites.mjs](acceptance/transcripts/suites.mjs); a snapshot change needs a decision citing INV-COST-1 or INV-COMM-1.

`check:transcripts` boots a host and, per preset, compares full text and hashes. [<preset>.txt](acceptance/transcripts/) holds the normalized system prompt and tool schemas in name order as canonical JSON; [snapshots.json](acceptance/transcripts/snapshots.json) keeps prompt/tool hashes. Paths, versions, timestamps, ids, and ports become fixed markers; credentials are redacted. Drift fails with a unified diff (line numbers and context) until `evidence:transcripts-record --decision <path> --reason <text>` accepts it; each text file is capped at `MAX_TRANSCRIPT_TEXT_BYTES` (512 KiB), a missing `dsh` fails, and `npm run check:repo-rules` runs the structure and cap without a host.
