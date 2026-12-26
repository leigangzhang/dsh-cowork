# Agent Notes

One kind of design doc lives here. An **Agent Note** records a decision or proposal that affects this codebase — the *why* and *what we gave up*, the parts code and docs can't carry. This file defines where Agent Notes live, when to write one, and [the in-file format](#the-file-format).

## Layout and naming

Every Agent Note has two axes, both encoded in its **path** — `{lifecycle}/{class}/yyyy-mm-dd-topic-title.md`:

- **Lifecycle** (the top-level folder) is the Agent Note's status, and an Agent Note moves between folders as that status changes:
  - **`proposed/`** — proposals reviewed before implementation; not yet built (or only partly).
  - **`implemented/`** — the decision shipped. The file records what was decided and what was rejected, and is **kept current with what actually shipped**: when the code later moves a file, renames a symbol, or changes a key/default, the Agent Note is updated in the same change to match (facts only — paths, names, structure — not the decision itself). See [implemented/AGENTS.md](implemented/AGENTS.md).
  - **`rejected/`** — the proposal was considered and declined. Keep it only while its rationale prevents a tempting, meaningful mistake; otherwise delete it. A proposal absorbed by a plan or superseded by another decision is not declined here: record its disposition in the disposition record and delete it directly.
- **Class** (the nested folder) is the *kind* of decision — see [Classification](#classification) below.

The date in the filename is when the topic was **first proposed** (per git history). Cross-references between Agent Notes use relative markdown links such as `../../implemented/<class>/yyyy-mm-dd-topic.md` — never bare prose or numbers — so they are mechanically checkable and survive moves between folders.

Every Agent Note has exactly one file: there is no `.zh.md` or sidecar counterpart here.

The active lifecycle tree is the working inventory: browse its lifecycle/class folders or search the repository with `rg <keyword> .agents/notes`. From the repository root `rg` also needs `--hidden` to search dot-directories; to search the archive, name `.agents/notes/archived` directly. The root `.rgignore` hides that directory for normal searches, while `git grep` does not read `.rgignore` and still returns archived records. Do not add a centralized `INDEX.md`: it repeats the information already encoded in paths and makes unrelated changes contend for one shared file. Low-future-value implemented records move to the separate frozen [archived/](archived/AGENTS.md) tree described below.

## Classification

Each Agent Note belongs to one path-encoded class from the closed set enforced by [tools/note-errors.mjs](../../tools/note-errors.mjs): `feature` / `bug-fix` / `simplification` / `architecture` / `process` / `testing`. Adding a class requires updating that set and this section.

| Class | What it covers |
|---|---|
| `feature` | A new user- or model-facing capability. |
| `bug-fix` | Corrects a defect or closes a gap a postmortem surfaced. |
| `simplification` | Removes code, behavior, or surface area without adding a capability. |
| `architecture` | A structural decision about the **shipped source** — how modules relate, what the runtime vocabulary is. |
| `process` | Tooling, policy, or workflow **around** the code — gates, the package manager, vendoring — not runtime behavior. |
| `testing` | Test infrastructure and strategy. |

The `architecture` / `process` line: **architecture** is about the source we ship; **process** is the surrounding tooling and workflow. (`refactor` is deliberately absent — it overlaps `simplification`, whose discriminator, "does observable behavior change?", already covers it.)

## Archiving and deletion

Delete an implemented Agent Note when it only records a small UI adjustment or a purely mechanical change. Archive an implemented Agent Note when the shipped decision is complete, its rationale is unlikely to guide future work, and the record still has historical value. Keep it active when its alternatives, ownership boundary, negative guarantee, durable or wire semantics, security rule, or reintroduction condition remains useful. Never archive a proposed note. A proposal that was merged into a plan or superseded is not rejected: record its disposition in the disposition record and delete it directly. `rejected/` holds only rejections whose rationale still prevents a tempting, meaningful mistake; delete a rejected note once it loses that warning value. Use the [archive-agent-notes](../skills/archive-agent-notes/SKILL.md) workflow rather than word count, age, or a target quota.

The archive is path-encoded as `archived/{class}/yyyy-mm-dd-topic-title.md`; `implemented` is deliberately absent because only implemented notes can enter it. An archival change moves the single file, retains `Status: implemented`, inserts an `Archived: YYYY-MM-DD` line immediately below that status, and repairs or deletes inbound links. These are the only permitted content changes during archival.

Once sealed, every archived note is permanently frozen. Do not edit, translate, reformat, update, move, or delete it, and do not treat it as authority for current behavior. `archived/manifest.json` records the SHA-256 of every archived file and is append-only. Documentation gates skip archived sources, including their outbound links; active prose may still link into an archived note when it intentionally cites history, and the target must exist. [tools/archived-notes.mjs](../../tools/archived-notes.mjs) enforces the closed class tree, archive metadata, and the append-only manifest; `node tools/archived-notes.mjs --write` appends hashes for newly archived files. Without `.git`, the check verifies only the current manifest hashes. Implemented records must name existing repository paths in inline code; a path to a deleted file is allowed only with a record-and-path entry and reason in [tools/note-path-exceptions.json](../../tools/note-path-exceptions.json). The check runs on every line and does not skip fenced code blocks, so an inline-code path inside a fenced example must exist too; it skips archived, proposed, and rejected records and spans containing whitespace, `*`, or `<`. Brace shorthand is not expanded and is checked as a literal path. An all-digit suffix is accepted when the path is an existing repository directory, as with a versioned directory name.

## When to write one

Write an Agent Note on user request or when a change introduces a public tool, a stored format, or a preset contract; changes the thread lifecycle or the handoff schema; chooses one architecture over another; or changes what the next agent may or may not do. A substantial future proposal starts in `proposed/`; a decision already made starts in `implemented/`. Pick the class folder that matches the decision.

Updating the Agent Note that already owns the decision satisfies the rule; do not create a duplicate. Routine fixes, wording changes, individual commits, review rounds, and subtasks do not need a record. One workflow gets at most one record; consolidate related decisions instead of creating a family of fine-grained records.

Facts may be corrected in place; the decision itself may not be rewritten — a changed decision gets a new record cross-linked with the old one. An implemented record that is fully superseded is not silently replaced: the new record says what it supersedes and both link each other, unless it is consolidated and deleted under [Consolidation](#consolidation).

### Consolidation

An implemented Agent Note that is fully superseded may be consolidated into the current owning note and deleted. Before deletion, the owner must preserve every unique rationale, alternative, consequence, required verification, and named coverage gap from the old record, repair every inbound link, and state in the owning note what it absorbed. Partial supersession does not qualify: keep both notes active and cross-linked, and keep every fact that remains current up to date. Consolidation must not rely on git history as the only copy of the old rationale.

## The file format

Every active Agent Note follows one in-file format. Archived notes retain the format they had when sealed plus the `Archived:` line below `Status: implemented`.

### The header block

Every record opens with its lifecycle title line, a blank line, and `Status:` / `Date:` / `Class:` lines:

- `# Proposal: <title>` for `proposed/`
- `# Decision: <title>` for `implemented/`
- `# Rejected: <topic>` for `rejected/`
- `Status: proposed`, `Status: implemented`, or `Status: rejected`
- `Date: yyyy-mm-dd`, matching the filename date
- `Class: <class>`, matching the folder

The filename holds the first-proposed date; the `Date:` line repeats it so the checkout and the file agree.

### The body skeleton

Every Agent Note opens its body with `## Problem` — the motivation, written to stand without the solution. Recurring sections use these canonical names; genuinely bespoke technical sections remain free-form between the required ones.

#### `proposed/`

```markdown
## Problem
## Proposal
## Invariant impact
…bespoke sections…
## Alternatives considered
## Acceptance criteria
## Risks
```

`## Proposal` is the intended change and may legitimately speak in the future tense. `## Invariant impact` says which product invariants the change adds, changes, or removes, or that it does not alter a product invariant; it is required only for records dated 2026-12-01 or later. `## Acceptance criteria` says what observable state means done. `## Risks` covers what could go wrong and what the change knowingly gives up.

#### `implemented/`

```markdown
## Problem
## Decision
## Invariant impact
…bespoke sections…
## Alternatives considered
## Consequences
## Testing
```

`## Decision` describes shipped reality in the present tense, and the whole file is kept current with it per [implemented/AGENTS.md](implemented/AGENTS.md). `## Invariant impact` lists the product invariants the landed change added, changed, or removed, or states that it does not alter a product invariant; it is required only for records dated 2026-12-01 or later. `## Consequences` records what the trade-off cost and bought. Proposal-era headings are spec-speak here and the gate rejects them: `## Proposal`, `## Plan`, `## Migration plan`, and `## Acceptance criteria` may not appear in an implemented record. `## Testing` carries criterion bullets that name an `[id]` and cite a declared workflow surface.

#### `rejected/`

A rejected Agent Note is the proposal, frozen: it keeps whatever proposal-time sections it had, and the verdict lives in `## Why rejected`. The header block, `## Problem`, `## Proposal`, `## Alternatives considered`, and `## Why rejected` apply; records dated 2026-12-01 or later also carry `## Invariant impact` between `## Proposal` and `## Alternatives considered`, written like the implemented skeleton. `## Why rejected` records the evidence, what the verdict rules out, and what would make a future proposal win.

### Alternatives considered — mandatory

Every Agent Note carries a non-empty `## Alternatives considered` section: each genuine alternative and why it lost. A decision recorded without what it beat invites re-litigation — the failure Agent Notes exist to prevent.

### Moving between lifecycles

Moving a file between lifecycle folders means updating the status and re-satisfying that folder's skeleton in the same change — the gate fails the move otherwise. Concretely, `proposed/` → `implemented/` rewrites `## Proposal` into a present-tense `## Decision`, folds `## Acceptance criteria` and `## Risks` into `## Consequences` or a present-tense `## Testing`, and drops plans in favor of what shipped. `proposed/` → `rejected/` keeps the frozen body and moves to `rejected/TEMPLATE.md` format.
