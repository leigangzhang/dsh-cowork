---
name: write-docs
description: Use when creating, restructuring, auditing, or reviewing a README, guide, generated reference, or Markdown document — including editing one alongside a code change — or deciding its structure, placement, kind, budget, or publication, or before claiming a documented command, default, or error behaves as written; ordinary comments belong to prose-standard, while comments asserting command, default, or error behavior belong here.
---

# Write documentation

**The only valid evidence for an operational claim is that you ran it.** Everything below follows from that. The rules live in [docs/AGENTS.md](../../../docs/AGENTS.md#document-kinds); this skill answers only "when do I apply which rule".

**Name the concept before you write it.** A word that already means something in this repository may not be reused for something else: check [docs/glossary.md](../../../docs/glossary.md), and if the word is new, add the entry in the same change.

**Write to the reader.** For a human-facing reply, PR, or release note, use the plain-language replacements in [references/plain-language.md](references/plain-language.md); the glossary defines the term, that reference says how to say it to someone who has not read the glossary.

## When to use

- Writing or restructuring a README, a guide, a reference page, or a generated page.
- Reviewing documentation, including your own.
- Giving a document a kind, a budget, or a publication decision.
- About to write down a command, a default, an error, or a platform difference.

## How

**1. Classify before writing.** Every document is one of two things, by **purpose**:

- **tutorial**: an ordered path to a result, introducing only the concepts each step needs right then;
- **reference**: a lookup scope describing current behaviour, with no teaching order.

Substantial as both means two documents. Classification comes first, then the kind ([kind table](../../../docs/AGENTS.md#document-kinds)) — the kind fixes the skeleton, the budget, and the reader.

**2. Put it in its nearest owner.** A package contract sits next to the package code; cross-package learning goes into `docs/`. One home per fact: when a sentence appears twice, delete one copy and link the other. The placement table is in [one home per fact](../../../docs/AGENTS.md#one-home-per-fact).

**3. Decide link, mirror, or generate first.** Default to a link: the fact lives in source, configuration, or a generator, and the document says what it is and where to look. Mirror only when it must be shown verbatim, and register it with a byte-for-byte check against its source region. Generate only when a whole page is exported from one source; change the generator rather than the page, and give it a `--check` command on a workflow surface. This repository has no mirror registry or generated page today, so introducing either adds the missing registry and check in the same change. Restatement is drift.

**4. Verify by executing.**

- Run every command, config snippet, and example the way the page will present it; write down only what you observed, including the exact output and the failure mode.
- **Delete anything you cannot reproduce.** Do not carry a command, a default, or a behaviour over from memory, from analogy, or from a neighbouring page.
- When an assertion fails to reproduce, **change the assertion, not the test**.

**5. Write from the reader's side.**

- Open with what the reader can **do** with it, not with what it is internally.
- Current state only. History lives in commits and decision records: no "it used to be", no "this version changed it".
- Do not narrate control flow, tests, or your own reasoning path.
- Follow [the structure-and-style reference](references/structure-and-style.md) for page order, reader-depth progression, H2 lead-ins, folds, and controlled technical English.

**6. Work through a budget in order.** Over budget: **relocate → condense → raise the number last**, and say why when you raise it. Budgets are counted by lines, words, or bytes.

**7. Publication is an explicit decision.** A new page must be classified `public` or `internal` in [tools/publish.json](../../../tools/publish.json); a file that is neither is a silent omission and the gate goes red. The manifest is the switch, not the projection.

**8. Walk the slop checklist before handing it over.** Duplicated rules, history out of bounds, status annotations, hand-copied catalogs, reasoning-trace leakage, paragraph walls, emphasis inflation, prose restating code ([The slop checklist](../../../docs/AGENTS.md#the-slop-checklist)); whatever can be pinned as a check, pin.

## Corpus audit

When auditing a corpus, read the owning contracts first: [docs/AGENTS.md](../../../docs/AGENTS.md), [.agents/notes/README.md](../../../.agents/notes/README.md), and the root `AGENTS.md`. Exclude `.agents/notes/archived/` from audits and edits.

Make one structural pass over every human-facing document in scope, not Agent Notes: identify its subject and location, set the detail level and move deeper material to its owner with a link, classify tutorial or reference by purpose, order tutorial concepts by prerequisite, split substantial mixed forms, and assign the kind by its mechanical facts. Check links and placement; a move updates inbound links and [tools/publish.json](../../../tools/publish.json) in the same change.

Scan for slop with the cheapest probes first: delegate session leakage to [trim-cot-leakage](../trim-cot-leakage/SKILL.md), grep distinctive phrases for duplicated rules, replace hand-copied catalogs and status inventories with their owning source, and remove migration plans or future-tense spec language from implemented Agent Notes. Measure outlier pages and sections; if cutting prose changes promised behavior, propose the behavior change first. Keep each load-bearing rule, preferably one to three lines plus a link to its rationale.

## Quality criteria

Review against these definitions; every section opens with a short orienting paragraph before subsections or exhaustive detail.

- **Brief:** the common path carries only facts needed for its outcome; exhaustive truth sits one direct link away.
- **Intuitive:** prerequisites precede dependents, the next action is obvious, and headings use searchable terms.
- **Friendly:** readers recognize success, see risk before acting, recover from failure, and can go deeper.
- **Accurate:** each durable claim has one owner and a proportionate verification path.
- **Agent-readable:** stable headings, anchors, terms, ownership, and status support targeted retrieval.
- **Newcomer-complete:** a professional engineer with no repository context can reconstruct the subject through three to five linked pages.

No universal word limit applies to exhaustive references. Measure entry-path length, unrelated material scanned per lookup, largest section, heading count, and page size; split by an existing domain owner when retrieval cost is high.

## Verification

- Every command on the page has been run, and its result is cited.
- Links resolve and budgets hold: `npm run check:repo-rules`.
- A new page is classified in `tools/publish.json`, and the publication set contains no broken promise.
- If a generated page was introduced, its generator's `--check` command is green; there are no generated pages today.
- If the reading surface changed, re-read the text the agent actually sees, starting at [docs/README.md](../../../docs/README.md).

## Anti-patterns

- A summary that states the subject's internal identity instead of its use.
- A command copied from a neighbouring page.
- A document that describes this change rather than the current state.
- Hand-editing a generated page, or changing the source without re-running the generator.
- Assuming a page ships because it exists.
- Raising a budget number instead of moving content to the home it belongs in.
- Adding a mirror block without its registry entry and comparison check.
