# Page structure and style

Writing-level hierarchy for documents `write-docs` handles. The document kind skeleton in [docs/AGENTS.md](../../../../docs/AGENTS.md#document-kinds) and the page's owner come first; this reference covers ordering and English within that shape.

## Page order

Open an authored page with the H1 title and a short front door stating what a newcomer can do or observe, why it matters, the main model, and the most important boundary. Use a `Summary` or table of contents only where that kind or page already uses one; do not force either wrapper around small rule files, templates, generated fragments, or parser-owned formats.

## Section progression

Open every substantive H2 with a short orienting paragraph before tables, code, or H3 subsections. State the section's subject and decision-relevant point; do not repeat its full contents. Within a page:

1. Basic use: when to choose the feature, required inputs, shortest safe example, observable success, and likely recovery.
2. Advanced use: configuration choices, limits, operations, and integration behavior.
3. Developer detail: ownership, lifecycle, data model, failures, performance, security, and extension points worth maintaining.

Fold heavy developer detail behind a `<details>` block when the format supports it, keeping the heading and anchor visible; blank line after `<summary>`, Markdown lines at column 0, close after a blank line. Fold concept-level design plus links for detail, not API catalogs or restated JSDoc. Keep one rule in one small file when it has its own owner, change cadence, or validation; an index links children by purpose.

## Controlled technical English

Use an ASD-STE100-inspired review pass for English prose an agent, translator, or non-native reader must parse; this is a clarity discipline, not certified compliance.

- Name the actor and action; prefer active voice when the actor matters.
- Use one stable term per concept; prefer direct verbs over nominalizations.
- Put one instruction in each sentence; use a list for three or more steps or conditions.
- Split long clause chains and semicolons; keep each paragraph on one topic.
- Remove unsupported adjectives and stacked hedges while preserving facts and uncertainty.

Treat 20 words for an instruction and 25 for a description as prompts, not gates. Keep a longer sentence when splitting would hide a condition or relationship. Never remove or strengthen `must`, `may`, `never`, timing, exceptions, or numbers for a length target; [prose-standard](../../prose-standard/SKILL.md) owns the complete-proposition rule.

## Separators and emphasis

Use a horizontal rule between major parts only where the page's kind or existing convention uses one, with a blank line around it. Reserve bold for the clause that changes behavior or the comparison that matters; headings, lists, and tables carry structure so emphasis does not inflate.
