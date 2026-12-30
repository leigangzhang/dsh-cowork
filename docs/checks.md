# Check-system rules

The rules every check, gate, command, and workflow follows here. The guard for each rule lives in [tests/guards/checks-rules.test.mjs](../tests/guards/checks-rules.test.mjs); a rule that the tree does not satisfy yet is recorded there with the PR that will fix it, and the guard fails whenever that list changes.

## Terms

- **gate** — one check that passes or fails, declared in [tools/gates/graph.mjs](../tools/gates/graph.mjs).
- **mode** — a named set of gates that one `npm run gates -- <mode>` run schedules.
- **job** — one GitHub Actions job in a workflow under `.github/workflows/`.
- **lane** — only one column of the release evidence record (`release.json`). Do not use it for a mode, a gate, a job, or a script.

Use these words consistently in code, documentation, and CI step names, and do not call a single script a lane.

## Rule 1 — Terms

Use **gate**, **mode**, **job**, and **lane** only with the meanings above in code, documentation, and CI step names. A CI step that runs a mode is named for the mode as a job step, never `Run <mode> lane`.

Guard: reject workflow step names and documentation that use `lane` for a non-evidence item, and the `.github/AGENTS.md` step-prefix rule that prescribes one.

## Rule 2 — One entry point

PR, nightly, release, and pre-push workflows run their checks through `npm run gates -- <mode>`. Only local iteration and a gate's internal steps may call npm scripts directly; to run one gate, use `npm run gates -- run <gate>`. A workflow must not call a script owned by a gate.

Guard: scan every workflow's `run` commands for calls to a script referenced by a gate declaration, and assert PR, nightly, release, and pre-push run a `gates` mode.

## Rule 3 — Naming

npm scripts are named `<domain>:<object>`; the domain is one of `check`, `test`, `coverage`, `evidence`, `release`, or `dev`. Every `check:`, `test:`, and `coverage:` script has a gate whose id is the script name with `:` replaced by `-`; a host-role variant adds the `-floor` suffix. A gate invokes the script whose name converts to its id; a `-floor` instance reuses its latest script. `dev:`, `evidence:`, and `release:` scripts change or generate files and need no gate. CI display names remain descriptive phrases, not gate ids.

`build`, `test`, `gates`, and npm lifecycle scripts (`prepack`, `prepublishOnly`) are exempt.

Guard: assert script names and gate ids infer each other, every gate calls its same-name script, and every name uses a declared domain.

## Rule 4 — One definition

A gate's command, dependencies, `requiresBuild`, base (`required`, `identity-only`, or `none`), host roles (`roles`, expanded to `-floor`), timeout, cleanup budget, and `summary` fragment kind are declared only in [tools/gates/graph.mjs](../tools/gates/graph.mjs). A gate that declares `requiresBuild` must reach `build` through `needs`/`after` in the full graph and inside every mode that schedules it with `build`. Workflows, job summaries, and nightly issues read the graph or the workflow YAML itself; they do not keep a second hand-written list. `graph-validation` rejects a graph that omits these declarations.

Guard: check every gate declares its base, cleanup budget, and summary kind; reject second step lists in summaries, issues, and workflows; step labels come from workflow YAML.

## Rule 5 — Modes compose from base sets

Modes compose base sets. Each gate belongs to a mode. The guard checks differences, including `pr = static ∪ health ∪ unit ∪ (heavy − observe)`. When the base equals HEAD, a gate that requires a base is recorded as skipped instead of silently running with an empty range.

Code health waits for selected unit coverage. Reuse verifies reports. Independent measurements reserve fresh runs. Scheduled producers claim attempts once. Gaps waits for selected producers and measures missing layers only when none participated.

Record defaults to the unique merge base of HEAD and the exact local `refs/remotes/origin/main` commit. An explicit base takes precedence. The runner rejects incomplete history or an unstable reference before starting. Scheduled browser checks require DSH and Chromium. Standalone browser diagnostics may skip missing tools.

Guard: check composition, membership, and base-equals-HEAD skips.

## Rule 6 — Release validates, it does not rerun

Before publishing, release verification checks that the tag commit is on `main`, that it came from a merged pull request whose head passed the required check `Require all checks to pass`, that the main push CI for the commit did not fail, and that Heavy Nightly succeeded on that commit. A commit not produced by a merged PR fails closed. Release then runs only its own gates. Local publish is forbidden: `prepublishOnly` refuses to run outside the release workflow.

[Record recovery](heavy-run.md#8-宿主矩阵地板与最新).

Guard: in [tests/guards/checks-rules.test.mjs](../tests/guards/checks-rules.test.mjs), check main ancestry, merged-PR required-check, main push CI, Heavy Nightly, `gates release`, no PR-check reruns, and local-publish refusal; the dry-run guard lives in [release-workflow.test.mjs](../tests/guards/release-workflow.test.mjs).

## Rule 7 — Processes and locks belong to the runner

The runner alone holds the machine lock. Each detached gate group uses an injectable descendant enumerator. Timeout, fail-fast, SIGINT, SIGTERM, and SIGHUP share SIGTERM, grace, SIGKILL, bounded confirmation; a second signal force-kills and exits. Grace is the cleanup budget plus the shared margin; timeout plus grace stays below the job limit, enforced by `graph-validation`. Gate scripts clean up only processes they started. Builds and consumers validate and publish under one worktree lock.

Guard: check lock cancellation, grace handling, cleanup paths, and the timeout-plus-grace bound; assert every gate's computed grace still equals the historical 20s.

Every record gate must declare a finite timeout that Node can schedule. Reuse misses, preparation and execution share one deadline. A timeout fails the gate and blocks publication.

## Rule 8 — Module boundaries

- Runtime code (`src/**` and `scripts/**`) never imports `tests/`.
- `scripts/ci/` holds GitHub integration only; `tools/` and `scripts/lib/` hold local checks and shared helpers.
- `scripts/lanes/` runs tests; `scripts/evidence/` only assembles and verifies evidence; `scripts/lib/` holds shared libraries.
- The scheduling layer (`tools/gates/`) never depends on `scripts/ci/`.
- Before checkout provides repository code, workflows run only inline bootstrap.

Guard: scan imports, script paths, evidence contents, and pre-checkout workflow steps.

## Rule 9 — Change and evidence

- One PR changes one dimension: behavior, structure, or naming.
- Changing a gate id requires re-recording `release.json`.
- Historical plans and handoffs under `docs/plan/**` stay frozen; renames change link targets only.
- A new rule ships with its guard in the same PR.

Guard: verify the rules document and the review checklist carry rule 9, every documented rule has a guard, and every gate id in `release.json` still exists in the graph.
