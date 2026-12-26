# Documentation standard

The documentation rules for this repository. Every command named here runs.

A **skill** is the one kind whose reader is a model: its `description` is a load condition (`Use when …`), not a summary, and its body carries the decision logic. A skill carries no validation logic: the host owns the loader, and `npm run check:repo-rules` proves the description reads as a trigger, never that it loaded. Skills: [write-docs](../.agents/skills/write-docs/SKILL.md) structure/placement/publication; [prose-standard](../.agents/skills/prose-standard/SKILL.md) text content/removal; [trim-cot-leakage](../.agents/skills/trim-cot-leakage/SKILL.md) traces.

## Document kinds

Every document gets one kind; the kind fixes its skeleton and its reader. The kind follows from **mechanical facts** — which question it answers and who reads it — never from the directory name.

| kind | It answers | Not its job |
|---|---|---|
| guide ([README.md](../README.md), this file, [testing.md](testing.md), [architecture.md](architecture.md), [agent-teams.md](agent-teams.md), [tests/mutation.md](../tests/mutation.md)) | One learning path, or one current rule | Restating the homes it links to |
| standing-rules ([AGENTS.md](../AGENTS.md), [src/AGENTS.md](../src/AGENTS.md), [tests/AGENTS.md](../tests/AGENTS.md)) | The rules an agent obeys in every task under that scope | Explanations and examples |
| index ([docs/README.md](README.md) and the other index pages) | Where to find what | Any rule or fact of its own |
| plan ([plan/README.md](./plan/README.md) indexes them) | One version's scope, milestones, acceptance, and record directory | Delivered behavior |
| contract (the current version's `contract.md`, indexed by [plan/README.md](./plan/README.md)) | What one version must hold, and the lane that verifies each obligation | The checks themselves |
| reference ([glossary.md](glossary.md), [subsystems/](subsystems/README.md), [tests/acceptance.md](../tests/acceptance.md)) | A current fact looked up by name or term | Teaching paths, rationale |
| record ([.agents/notes/](../.agents/notes/README.md) and the version records) | One decision, design, review, delivery, or handoff | Current-state rules |
| skill ([.agents/skills/](../.agents/skills/README.md)) | When to do what | Validation logic and contracts |
| template (`*/TEMPLATE.md`) | What a record should look like | Real content |
| switch ([tools/publish.json](../tools/publish.json), [tools/kinds.json](../tools/kinds.json)) | Which files may ship, and each document's kind | A second allow-list or kind map |

To add a kind, supply its skeleton, home, and mapping check, then declare it in [tools/kinds.json](../tools/kinds.json). `generated` is not a kind here: no page is generated.

**Names.** Uppercase is reserved for names a tool or reader looks up: `README.md`, `AGENTS.md`, `SKILL.md`, `TEMPLATE.md`, `PLAN.md`, `KNOWN_ISSUES.md`. Version plans and contracts are fixed names; other new files are lowercase kebab-case, and a change of kind renames the file.

## Directory layout

`docs/` root holds the index, general rules, current guides and references, and standalone pages. A file moves into its family directory; directories group families, not kinds.

| Path | Holds | Does not hold |
|---|---|---|
| `docs/` | index, current guides and references, standalone pages | records, or a second file in an existing family |
| `docs/architecture.md` | the cross-subsystem map | one subsystem's full reference |
| `docs/subsystems/` | one reference page per subsystem plus their index | a second page for the same subsystem, or records |
| `docs/plan/README.md` | the only statement of which version is current, and the record index | current rules |
| `docs/plan/v0.x/` | that version's `PLAN.md`, `contract.md`, `design/`, and `handoff/`, frozen when it closes | another version's files, or current rules |
| `.agents/skills/client-ui-write/references/`, `.agents/skills/client-ui-review/references/` | UI rules, product facts, review method and cases | replication history or current product contracts |
| `docs/postmortem/` | postmortem records, their index and template | decisions, handoffs, or test strategy |
| `tests/<lane>.md` | one test lane's rules that depend on its own data files | the testing strategy, or conventions for test code |

Do not create `guides/` or `references/` directories: those are document kinds, not families. `docs/plan/v0.x/` is the exception — one version family holding its plan, contract, design, and handoff. When a standalone file gains a sibling, move both and update links and [tools/publish.json](../tools/publish.json) together. The `docs-layout` guard rejects root records, records outside `docs/plan/v*/handoff/`, designs outside `docs/plan/v*/design/<feature>/`, and files under the removed `docs/design/`, `docs/ui/`, and `docs/handoff*` pools. Raw discussion stays in `.dsh-cowork/discussion/` (gitignored).

## One home per fact

A fact lives in one home; everywhere else links there.

| One fact | Its home | Not its home |
|---|---|---|
| Which version is current, and its scope and acceptance | [plan/README.md](./plan/README.md) and the `PLAN.md` it points at | Delivered behavior |
| Composition, lifecycle, and where new behavior goes | [architecture.md](architecture.md) | Type definitions, version history |
| One subsystem's current behavior | [subsystems/](subsystems/README.md) | Another subsystem's details |
| Why a choice was made, and what it gave up | [.agents/notes/](../.agents/notes/README.md) | Current-state rules |
| What a word means, and how to say it plainly | [glossary.md](glossary.md), [plain-language.md](../.agents/skills/write-docs/references/plain-language.md) | Definition and replacement in one file |
| What a check runs, and what may ship | [tools/workflow.json](../tools/workflow.json), [tools/publish.json](../tools/publish.json) | A hand-copied checklist, number, or allow-list |

**Restatement is drift**: when a sentence appears twice, delete one and link the other. A machine-catchable restatement is pinned in [tools/check-invariants.mjs](../tools/check-invariants.mjs).

## Tutorial or reference

Every document is one or the other, by **purpose** not path: a **tutorial** is an ordered path to a result, introducing only what each step needs; a **reference** is a lookup scope of current behaviour. Substantial in both → split it; a small part of the other form → label that section. State the starting point, observable result, and likely failure and recovery before the details; order by prerequisite, not implementation sequence.

## Generated, mirrored, or linked

A fact enters documentation in one of three ways; default to a link:

1. **link**: the fact lives in source, configuration, or a generator; the document says what it is and where to look.
2. **mirror**: a fenced block plus a registry entry, compared byte for byte against a source region marked `begin`/`end`, updated together. There is no mirror registry here; adding one needs its registry and check in the same change.
3. **generate**: a whole page exported by a generator. It is read-only — change the generator, re-run generation, never patch the page — and its authority is **the generator plus a freshness gate**, never the text.

Every generated page declares a `--check` command on its [tools/workflow.json](../tools/workflow.json) surface, which must exist first. Do not paste an interface into prose; link the declaration.

## Budgets

A standing document is a budget, not a warehouse; its number is not written here: [tools/workflow.json](../tools/workflow.json) owns every `budget` check (`maxLines`, `maxWords`, `maxBytes`) and is where one is raised. Over budget, in order: **relocate** content that belongs elsewhere and leave a one-line link; **condense** what does belong; **raise the number** only when the words need the space, and say why in the commit.

Checks count lines, whitespace-separated words, or bytes; Chinese pages use line ceilings (words undercount them), English pages use word ceilings. Within 5%, relocate or condense.

## Publication

**A file existing is not a file shipping.** [tools/publish.json](../tools/publish.json) is the only switch, classifying every Markdown file as `public` or `internal`:

- `public` **names files one by one** and accepts no glob: publication promises a file, not a directory;
- `internal` may be declared by home and must state why the file stays; being empty is fine;
- every file hits **exactly** one declaration: a silent omission and a double match are both red, as is a `public` entry with no file behind it.

Consumers build from `public` files; the repository Markdown stays the editable source.

## The slop checklist

What a machine can decide is pinned as a check; the rest stays in review:

- **duplicated rules**: find one distinctive phrase, keep one home, link the rest, pin what can be pinned.
- **history out of bounds**: "it used to be" in a current-state document → a decision record.
- **implementation-status annotations and hand-copied catalogs**: "implemented"/"will later…" rots (the layout and manifests are the status), and an authoritative source or generator must not be copied into a list of tools, events, packages, or checks.
- **reasoning-trace leakage**: step-by-step narration, proof of an obvious branch, test walk-throughs, rejected alternatives. Keep the conclusion, delete the path.
- **paragraph walls and emphasis inflation**: split a paragraph carrying several rules; bold everywhere means nothing stands out.
- **prose restating code**: write the contract, failure modes, timing, and ownership, not the control flow.

## Known limits

- `publish-manifest` guarantees only an exactly-once classification and stated reasons; a site build's selection is its own `docs` command. Checks live in [tools/workflow.json](../tools/workflow.json) and run via [tools/doc-gate-engine.mjs](../tools/doc-gate-engine.mjs); each kind has an invalid/valid self-test, and checks are path- and shape-shaped, so semantic quality stays in review.
- There is no generated-page freshness check while there is no generated page; the first one arrives with its `--check` command and a workflow surface.
- `npm run check:repo-rules` proves a skill's front matter, trigger-shaped description, and no frozen plan path in Markdown; it cannot prove the host loaded the skill.
