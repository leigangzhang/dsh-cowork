# Documentation index

This page routes; it states no rule and no fact of its own. Every answer lives in the home linked here, and [AGENTS.md](AGENTS.md) owns placement, kinds, and budgets.

| Your question | Where to go |
|---|---|
| What the plugin is, and how to install or remove it | [README.md](../README.md) |
| What the product is made of, how a request flows, where new behavior goes | [architecture.md](architecture.md) |
| One subsystem's vocabulary, data structures, state machine, and wiring | [subsystems/README.md](subsystems/README.md); routing, topic, work item, inbox, artifact, context, decision and handoff each have a page |
| Which version is current, and where its plans and records are | [plan/README.md](plan/README.md) |
| A feature's design intent, research, and template assets | [plan/README.md](plan/README.md) (the current version's `design/`) |
| How to set up, build, and link the package locally; GitHub Actions index for agents | [development.md](development.md#github-actions-与-ci) |
| How to change the UI: rules, components, geometry, states | [client-ui-write](../.agents/skills/client-ui-write/SKILL.md) and its [references](../.agents/skills/client-ui-write/references/cowork-ui.md) |
| How a UI change is judged: impact scope, evidence, findings, verdict | [client-ui-review](../.agents/skills/client-ui-review/SKILL.md) and its [cases](../.agents/skills/client-ui-review/references/review-cases.md) |
| Current panel screens, style homes, and UI verification | [cowork-ui.md](../.agents/skills/client-ui-write/references/cowork-ui.md); width, touch, and truncation rules are in [responsive-ui](../.agents/skills/responsive-ui/SKILL.md) |
| How to write, place, budget, and publish a document | [docs/AGENTS.md](AGENTS.md), with the procedure in [write-docs](../.agents/skills/write-docs/SKILL.md) |
| How the check system is defined: gate, mode, job, lane, naming, and evidence rules | [checks.md](checks.md) |
| Which contracts prose must keep, and which narration to cut | [prose-standard](../.agents/skills/prose-standard/SKILL.md) and [trim-cot-leakage](../.agents/skills/trim-cot-leakage/SKILL.md) |
| How to review a change, or judge whether a finding is fixed | [code-review](../.agents/skills/code-review/SKILL.md) |
| How to keep tests reliable under concurrent processes and shared host resources | [test-reliability](../.agents/skills/test-reliability/SKILL.md) |
| Which checks to run before pushing, and how to confirm `lib/` is current | [pre-push-checks](../.agents/skills/pre-push-checks/SKILL.md) |
| How to write a PR's motivation, changes, tests, evidence, and AI usage | [pr-description](../.agents/skills/pr-description/SKILL.md) |
| What can be deleted safely, and which obligations remain | [find-simplifications](../.agents/skills/find-simplifications/SKILL.md) |
| What a word means in this repository | [glossary.md](glossary.md); a plainer phrasing is in [plain-language.md](../.agents/skills/write-docs/references/plain-language.md) |
| What "verified" means here | [testing.md](testing.md) |
| How a product promise becomes release evidence: invariants, environments, transcripts | [tests/acceptance.md](../tests/acceptance.md) |
| How mutation testing selects, scores, gates, and ratchets | [tests/mutation.md](../tests/mutation.md) |
| Why a change travels from a branch to `main` this way: end-to-end process and design | [github-workflow.md](github-workflow.md) |
| Why heavy exists, how it runs end-to-end, and how to debug or roll it back | [heavy-run.md](heavy-run.md) |
| Who executes work, how stages are dispatched, and how changes are reviewed and merged | [dispatcher-sessions](../.agents/skills/dispatcher-sessions/SKILL.md); the compatibility pointer page is [agent-teams.md](agent-teams.md) |
| Why a failure happened, and how to classify and reproduce it | [postmortem/README.md](postmortem/README.md) |
| Which problems stay unfixed, and when to revisit them | [KNOWN_ISSUES.md](KNOWN_ISSUES.md) |
| The engineering rules and command entry points | [AGENTS.md](../AGENTS.md) |
| Which file may ship, and each file's kind | [tools/publish.json](../tools/publish.json), [tools/kinds.json](../tools/kinds.json) |
| How a decision record is written, and why | [.agents/notes/README.md](../.agents/notes/README.md) |
| Which evidence a change owes | [tools/workflow.json](../tools/workflow.json) |
| How topics, work items, inbox, and artifacts each behave | [subsystems/topic.md](subsystems/topic.md), [work-item.md](subsystems/work-item.md), [inbox.md](subsystems/inbox.md), [artifact.md](subsystems/artifact.md) |
| How a topic records decisions and hands results to master | [subsystems/decision-and-handoff.md](subsystems/decision-and-handoff.md) |
| Which gates and registrations a new file needs, and how to run the checks | [tools/README.md](../tools/README.md), [scripts/README.md](../scripts/README.md), [tests/guards/README.md](../tests/guards/README.md) |
| Stage dispatch, dispatcher sessions, and orchestration scripts | [.agents/skills/dispatcher-sessions/assets/README.md](../.agents/skills/dispatcher-sessions/assets/README.md) |
| Which files make up one layer | [architecture.md](architecture.md), [src/AGENTS.md](../src/AGENTS.md), and the directory indexes: [plan](../src/domains/plan/README.md), [document](../src/domains/document/README.md), [store](../src/store/README.md), [platform](../src/platform/README.md) |
