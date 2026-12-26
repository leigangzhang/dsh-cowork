# AGENTS.md

Standing orders for anyone — human or agent — changing this repository. This file loads in every session: entry points, hard rules, what to read before each surface, and the definition of done. Detail lives in the homes it links to; do not restate it here.

## Read first

- Which document answers this question: [docs/README.md](./docs/README.md).
- What the plugin is made of, and where new behavior belongs: [docs/architecture.md](./docs/architecture.md); read it before changing `src/`.
- Which version is current, and what it must deliver: [docs/plan/README.md](./docs/plan/README.md). Closed versions are history.
- Who executes work, and how it is reviewed and delivered: [docs/agent-teams.md](./docs/agent-teams.md).
- How this kind of task is done: [.agents/skills/README.md](./.agents/skills/README.md). A skill loads by its own `description`; this file does not mirror the catalog.
- What a word means here: [docs/glossary.md](./docs/glossary.md) before naming a new concept.

dsh-cowork is a DSH host plugin plus a browser panel: a master session routes a request into topic sessions, isolated work items, independent reviews, and visible delivery records. Product scope belongs to the current plan; this file never defines behavior.

## Hard rules

- **Authorization answers only the question asked.** A yes to one step does not authorize a retry, a wider scope, or a merge ([agent-teams.md](./docs/agent-teams.md)).
- **Numbers in reports cite their source.** Name the command, the gate ledger, or the `dev:session-cost` output; mark what cannot be reproduced as unverified instead of estimating.
- **Never read, echo, or commit secrets or personal data**, in files, logs, fixtures, or prompts, and never print a full process command line: query a PID and an executable name. No cloud upload, no `viking://` reads or writes from plugin code ([docs/testing.md](./docs/testing.md)).
- **One workstream branch.** Keep one `agent/<topic>` branch per authorized workflow; do not branch per commit, review round, or subtask. Exception: each Plan uses one `plan/<KEY>-<slug>` branch cut from `main`, each Task one `task/<KEY>-<n>-<slug>` branch cut from its Plan branch; task PRs target the Plan branch and the Plan merges to `main` via an integration PR ([github-workflow.md](./docs/github-workflow.md)).
- **Manual merge.** Merging is explicit and manual; no stack, auto-merge, or merge-queue machinery. One exception, under the user's long-term authorization recorded in the version handoff that [the plan index](./docs/plan/README.md) points at「自动执行规则」: the executing session may merge an `agent/redesign-*` PR only when every required check is green on the current head (`pr-gate` covers static, unit, heavy, and base freshness), the current head's `review-verdict:v2` is `pass` with no open findings, and the change is not high-sensitivity per the list there. Merge with `gh pr merge --merge`, never `--auto`. Every other PR stays a manual merge. If that authorization is moved or superseded, the exception lapses until the user re-authorizes it.
- **Base freshness is tested, not merged into review.** Do not update an agent branch because `main` advanced; PR jobs test the merge commit, and `base-recheck` re-adds the `recheck` label after a push to `main`. After a Plan branch advances, manually re-add `recheck` to open Task PRs and confirm `pr-gate` on the new merge commit. Conflict resolution changes the head.
- **Decision records track decisions, not frozen prose.** Create one only on user request or for a substantial public tool, format, preset, or architecture contract; one per workflow. Facts may be corrected in place; the decision itself may not be rewritten — a changed decision gets a new record cross-linked with the old one. ([.agents/notes/README.md](./.agents/notes/README.md))
- **门禁只走 gates；命名与定义见 [docs/checks.md](./docs/checks.md)。**
- **One home per fact; docs are code.** Every Markdown file is classified exactly once in [tools/publish.json](./tools/publish.json); code symbols follow the same rule ([docs/AGENTS.md](./docs/AGENTS.md)).
- **Topic = native DSH session.** Create topics only through `sessionController.create`; never expose a spawn or fork subagent as a user-openable session.
- **One orchestrator.** Do not add AgentTeams, `dsh-agent-hub`, `dsh-forge`, or `dsh-team-conductor` as runtime dependencies; borrow semantics, not packages.
- **Verify the world.** Re-run the command or re-read the file from outside the writer; report what did not run and what cannot be falsified.

## Before you change

| Surface | Read first |
|---|---|
| `src/` | [architecture.md](./docs/architecture.md), then [src/AGENTS.md](./src/AGENTS.md) |
| `tests/` | [docs/testing.md](./docs/testing.md), then [tests/AGENTS.md](./tests/AGENTS.md) |
| UI under `src/client/` | [client-ui-write](./.agents/skills/client-ui-write/SKILL.md) to change it, [client-ui-review](./.agents/skills/client-ui-review/SKILL.md) to judge it; width, touch or truncation also [responsive-ui](./.agents/skills/responsive-ui/SKILL.md) |
| `.github/` | [docs/development.md](./docs/development.md#github-actions-与-ci), then [.github/AGENTS.md](./.github/AGENTS.md) |
| `docs/` or any Markdown | [docs/AGENTS.md](./docs/AGENTS.md) |
| Execution, review, or merge process | [agent-teams.md](./docs/agent-teams.md), [github-workflow.md](./docs/github-workflow.md) |
| A skill or process asset | [.agents/skills/README.md](./.agents/skills/README.md) |

## Commands

Every command runs from the repository root.

```sh
npm run check:repo-rules              # executable document, workflow, and budget conventions
npm run check:rules-self-test    # prove the guards can fail
npm test                   # contract and behavior tests
npm run test:unit      # deterministic per-file unit coverage gate
npm run test:browser       # real host + Chromium panel check
npm run coverage:layered -- --base <verified-base>  # unit + browser, one artifact
npm run test:e2e           # keyless E2E scenarios in a temporary host
npm run test:host-smoke    # pack current lib/ and boot a temporary DSH profile
npm run check:typescript          # TypeScript check
npm run build              # host + client build from package-lock devDependencies
npm run dev:change-scope -- --base <verified-base>  # committed/staged/unstaged/untracked scope
npm run dev:fallow-audit -- --base <verified-base>  # introduced/worsened complexity and dead code
```

## Closing the gate

- A check that cannot pass under honest evidence is a gate defect. Name the exact call and report red; never bypass it, disable it, or claim green ([code-review](./.agents/skills/code-review/SKILL.md)).
- One retry for a failing command. A second identical failure means examine the check or the evidence, not run it a third time ([failure-triage](./.agents/skills/failure-triage/SKILL.md)).
- Never end a silent turn: if a check is red, name the failing command and what was tried.

## Run relevant checks locally

Before pushing, load [pre-push-checks](./.agents/skills/pre-push-checks/SKILL.md), confirm the live base, and run `npm run dev:change-scope -- --base <verified-base>`. Match evidence to the owning surface in [tools/workflow.json](./tools/workflow.json); run only the affected subset, and rehearse the full suite only on explicit request or when diagnosing CI. Report only commands that actually ran, with exit codes, and name every unrun check. `lib/` is gitignored build output: after changing `src/`, run `npm run build` before packaging or test-host-smoke, because a stale `lib/` is not detected by source hashes.

## Done

- Run `npm run check:repo-rules` for every change; add `npm run check:rules-self-test` after touching a skill, a guard, or `tools/workflow.json`.
- Opening a PR starts a fresh independent review on the current head; a new commit needs a new verdict. PR text follows [pr-description](./.agents/skills/pr-description/SKILL.md).
