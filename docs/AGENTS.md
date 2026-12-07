# Documentation standard

The documentation rules for this repository, adapted to its one-tier shape. Every command named here runs.

A **skill** is the one kind whose reader is a model: its `description` is a load condition (`Use when …`), not a summary; its body carries the decision logic; and its `## Verification` section names the gate to run. A skill carries no validation logic: the host owns the loader, and `npm run check` proves only that the description reads as a trigger, never that it loaded. The writing procedures live in [write-docs](../.agents/skills/write-docs/SKILL.md), [prose-standard](../.agents/skills/prose-standard/SKILL.md), and [trim-cot-leakage](../.agents/skills/trim-cot-leakage/SKILL.md).

## Document kinds

Every document gets one kind first, and the kind fixes its skeleton, its budget, and its reader. The kind follows from **mechanical facts** — which question it answers, and who reads it — never from the directory name.

| kind | It answers | Not its job |
|---|---|---|
| guide ([README.md](../README.md), this file, [testing.md](testing.md), [architecture.md](architecture.md), [agent-teams.md](agent-teams.md)) | One learning path, or one current rule | Restating what the homes it links to already say |
| standing-rules ([AGENTS.md](../AGENTS.md)) | The rules an agent must obey in every task | Explanations and examples |
| index ([docs/README.md](README.md), [plan index](./plan/README.md), [subsystems index](subsystems/README.md), [design index](./plan/v0.2/design/README.md), [skills README](../.agents/skills/README.md)) | Where to find what | Any rule or fact of its own |
| plan ([V0.1](./plan/v0.1/PLAN.md), [V0.2](./plan/v0.2/PLAN.md), [V0.3](./plan/v0.3/PLAN.md), [V0.4](./plan/v0.4/PLAN.md), [V0.5](./plan/v0.5/PLAN.md), [V0.7](./plan/v0.7/PLAN.md)) | One version's scope, milestones, acceptance, and ownership of its own record directory | Current behavior after the version closes |
| contract ([V0.5](./plan/v0.5/contract.md)) | What one version must hold, and the lane that verifies each obligation | Restating the checks; the executable rule lives in tests and tools |
| reference ([glossary.md](glossary.md), [plain-language.md](../.agents/skills/write-docs/references/plain-language.md), [KNOWN_ISSUES.md](KNOWN_ISSUES.md), [subsystems/](subsystems/README.md)) | A current fact looked up by name or term | Teaching paths, rationale |
| record ([.agents/notes/](../.agents/notes/README.md), [version records](./plan/README.md), [design records](./plan/v0.2/design/README.md)) | One decision, design, review, delivery, or handoff | Current-state rules |
| skill ([.agents/skills/](../.agents/skills/README.md)) | When to do what | Validation logic and contracts |
| template (`*/TEMPLATE.md`) | What a record should look like | Real content |
| switch ([tools/publish.json](../tools/publish.json), [tools/kinds.json](../tools/kinds.json)) | Which files may ship, and each document's kind | A second allow-list or kind map |

To add a kind, supply its skeleton, home, and a check that maps documents to it, then declare it in [tools/kinds.json](../tools/kinds.json); with one missing, no reader can judge that kind. A version contract is the `contract` kind: home `plan/v*/contract.md`, skeleton `## 契约`, check `contract-sections`. `generated` is not a kind here: no page is generated; introducing it needs its skeleton, home, and check in the same change.

**Names.** Uppercase is reserved for names a tool or reader looks up: `README.md`, `AGENTS.md`, `SKILL.md`, `TEMPLATE.md`, `PLAN.md`, `KNOWN_ISSUES.md`. Every version plan is `plan/v0.x/PLAN.md`; every contract is `contract.md`; other new files are lowercase kebab-case. A name is a label, never a kind signal, so a change of kind renames the file.

## Directory layout

`docs/` root holds the index, general rules, current guides and references, and standalone pages. A file moves into a subdirectory when it joins that family; directories group semantic families, not kinds.

| Path | Holds | Does not hold |
|---|---|---|
| `docs/` | index, general rules, current guides and references, standalone pages | records, or a second file in an existing family |
| `docs/architecture.md` | the cross-subsystem map: composition, lifecycle, extension points, where new behavior goes | one subsystem's full reference |
| `docs/subsystems/` | one reference page per subsystem plus their index | a second page for the same subsystem, or records |
| `docs/plan/README.md` | the only statement of which version is current, and the record index | current rules |
| `docs/plan/v0.x/` | that version's `PLAN.md`, `contract.md`, `design/`, and `handoff/`, frozen when it closes | another version's files, or current rules |
| `.agents/skills/client-ui-ux/references/` | UI design rules, product UI facts, cases, and their index | replication history or current product contracts |
| `docs/postmortem/` | postmortem records, their index and template | decisions, handoffs, or test strategy |

Do not create `guides/` or `references/` directories: those are document kinds, not semantic families. `docs/plan/v0.x/` is the exception: a version family gathering that version's plan, contract, design, and handoff. When a standalone file gains a second document of the same family, move both and update links and `tools/publish.json` in the same change. The `docs-layout` guard rejects records at the docs root, records outside `docs/plan/v*/handoff/`, designs outside `docs/plan/v*/design/<feature>/`, and tracked discussion files. Raw discussion and superseded assets stay in `.dsh-cowork/discussion/` (gitignored).

## One home per fact

A fact lives in one home; everywhere else links there.

| One fact | Its home | Not its home |
|---|---|---|
| Standing rules | [AGENTS.md](../AGENTS.md) | Stories, examples, situational flows |
| Which version is current | [plan/README.md](./plan/README.md) | Any other page |
| That version's scope, order, and acceptance | The current `PLAN.md`, reached from [plan/README.md](./plan/README.md) | Delivered behavior |
| That version's obligations and their verification | The version's `contract.md` | A second checklist |
| Composition, lifecycle, and where new behavior goes | [architecture.md](architecture.md) | Type definitions, version history |
| One subsystem's current behavior | [subsystems/](subsystems/README.md) | Another subsystem's details |
| Test strategy | [testing.md](testing.md) | Concrete commands (→ the changed surface's evidence) |
| Documentation rules | this file | Product contracts |
| Why a choice was made, and what it gave up | [.agents/notes/](../.agents/notes/README.md) | Current-state rules |
| What a word means, and how to say it plainly | [glossary.md](glossary.md), [plain-language.md](../.agents/skills/write-docs/references/plain-language.md) | Definition and replacement in one file |
| How work is executed, reviewed, and merged | [agent-teams.md](agent-teams.md) | A run's concrete goal (→ the stage template) |
| Interfaces, types, config keys | The declaration in source | A copy in a document, unless registered as a mirror |
| When to use a writing procedure | [.agents/skills/](../.agents/skills/README.md) | The rules the procedure applies |
| What a check runs | [tools/workflow.json](../tools/workflow.json) | A hand-copied checklist |
| What may be published, and each kind | [tools/publish.json](../tools/publish.json), [tools/kinds.json](../tools/kinds.json) | A second allow-list |
| Deferred issues and re-evaluation triggers | [KNOWN_ISSUES.md](KNOWN_ISSUES.md) | A second issue list |

**Restatement is drift**: when a sentence appears twice, delete one and link the other. A machine-catchable restatement is pinned in [tools/check-invariants.mjs](../tools/check-invariants.mjs).

## Tutorial or reference

Every document is one or the other, decided by **purpose**, not by path:

- **tutorial**: an ordered path to a result, introducing only the concepts each step needs right then;
- **reference**: a lookup scope describing current behaviour, with no teaching order.

Substantial in both → split it into two documents. Only a small part is the other form → label that section in place. Write the reader's starting point, the observable result, and the most likely failure and recovery path before the details. Order a tutorial by prerequisite, not by implementation order.

## Generated, mirrored, or linked

A fact enters documentation in one of three ways; default to a link:

1. **link**: the fact lives in source, configuration, or a generator, and the document says what it is and where to look.
2. **mirror**: when it must be shown verbatim, a fenced block in the document plus a registry entry, compared byte for byte against the source region marked `begin`/`end`. Registration and paste update in the same change. This repository has no mirror registry; adding one needs its registry and check in the same change.
3. **generate**: a whole page exported by a generator from one source. A generated page is read-only: change the generator, re-run the generation command, and never patch the page. Ask "is a link or a mirror enough?" before reaching for this one.

A generated page's authority comes from **the generator plus a freshness gate**, never from the text itself. Every generated page declares a `--check` command on its surface in `tools/workflow.json`. Introducing one needs its generator and `--check` command first. Do not paste an interface into prose; link the source declaration.

## Budgets

A standing document is a budget, not a warehouse. Over budget, in this order:

1. **relocate**: the content belongs in another home → move it there and leave a one-line link;
2. **condense**: it does belong here, but it can be shorter;
3. **raise the number**: only when the words genuinely need the space, and say why in the commit.

The checks count lines (`maxLines`), whitespace-separated words (`maxWords`), or bytes (`maxBytes`). Chinese pages use line ceilings (word counts undercount them); English pages use word ceilings. `AGENTS.md` is capped at 120 lines; this file at 2000 words, [testing.md](testing.md) at 1900, and [glossary.md](glossary.md) and [plain-language.md](../.agents/skills/write-docs/references/plain-language.md) at 1500 each. A version plan or contract is a record, not a standing document; it is frozen when the version closes rather than budgeted. Other standing docs stay short by review; a new hard budget needs a check. Within 5%, relocate or condense rather than adding words.

## Publication

**A file existing is not a file shipping.** [tools/publish.json](../tools/publish.json) is the only publication switch, and it classifies every Markdown file in the corpus as `public` or `internal`:

- `public` **names files one by one** and accepts no glob: publication is a promise about a file, not a directory, so a new page is added explicitly;
- `internal` may be declared by home and must state why the file stays in the repository; being empty for now is fine, because it is not a promise;
- every file must hit **exactly** one declaration: a file nobody matches is a **silent omission** and a file matching two is ambiguous — both are red;
- a `public` entry with no real file behind it is a broken link, and red.

Consumers build from these `public` files; the repository Markdown stays the editable source.

## The slop checklist

What a machine can decide is pinned as a check; what it cannot is left to review. Search for each of these:

- **duplicated rules**: search the whole text for one distinctive phrase, keep one home, and link the rest; what can be pinned as a check, pin.
- **history out of bounds**: "it used to be" or "this version changed it" inside a current-state document → move it into a decision record.
- **implementation-status annotations**: "implemented", "will later…". Status rots; the repository layout and the manifests are the status.
- **hand-copied catalogs**: when source or a generator is authoritative, do not copy a list of tools, events, packages, or checks into a document.
- **reasoning-trace leakage**: step-by-step implementation narration, proof of an obvious branch, test walk-throughs, rejected local alternatives. Keep the conclusion, delete the path.
- **paragraph walls**: one paragraph carrying several rules and parenthetical asides. Split it, or demote the detail to its home.
- **emphasis inflation**: bold and "critically" everywhere means nothing stands out.
- **prose restating code**: comments and documents restating control flow instead of writing down the contract, the failure modes, the timing, and the ownership.

## Known limits

- `publish-manifest` guarantees only that every file is classified once, that `public` names real files one by one, and that `internal` states a reason; whether a site build picks those files up is the build command on the `docs` surface, not this gate.
- The budget measures length, not density: a short file can still carry two rules or restate another home.
- Checks are declared in [tools/workflow.json](../tools/workflow.json) and run by [tools/doc-gate-engine.mjs](../tools/doc-gate-engine.mjs); every kind has an invalid/valid self-test.
- Checks are path- and shape-shaped; semantic quality stays in review.
- There is no generated-page freshness check while there is no generated page. The first generated page must arrive with its `--check` command and a workflow surface that runs it.
- `npm run check` proves a skill has front matter, a trigger-shaped `description`, and its four sections. It cannot prove the host loaded the skill when the work happened.
- `contract-sections` proves a version contract has a `## 契约` section. It cannot prove every obligation names a real verification lane; that stays in review.
