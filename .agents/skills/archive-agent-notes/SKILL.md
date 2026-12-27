---
name: archive-agent-notes
description: Use when adding, auditing, pruning, archiving, restoring, or reviewing Agent Notes in dsh-cowork; checks every new note for superseded active records, classifies implemented notes by future decision value, deletes rejected notes that no longer prevent a tempting mistake, and applies the frozen archived/{class} and manifest rules.
---

# Archive dsh-cowork Agent Notes

Reduce the active decision corpus without erasing history that can still guide work. Judge every note semantically; word count and age are discovery aids, never archive criteria.

## Read the contracts

Read [the Agent Note rules](../../notes/README.md), [the archive instructions](../../notes/archived/AGENTS.md), and the applicable active lifecycle instructions in [notes/AGENTS.md](../../notes/AGENTS.md) and [implemented/AGENTS.md](../../notes/implemented/AGENTS.md) before classifying. Use current code, configuration, docs, newer Agent Notes, and inbound links to establish whether a rationale still owns or constrains anything.

## Check supersession when adding a note

Every new Agent Note triggers a scoped audit of active notes covering the same decision, mechanism, or rejected alternative. Classify each full or partial supersession while writing the new note: archive qualifying implemented notes in the same PR, retain and cross-link partial supersessions or independently useful rationale, record and delete proposals that a plan absorbed or another decision superseded, and delete rejected notes that no longer prevent a plausible mistake. When the new owner absorbs every unique proposition, apply the [consolidation rule](../../notes/README.md#consolidation) rather than deferring a known match.

## Classify by future value

Apply these lifecycle-specific outcomes:

- **Implemented — keep active:** retain a note when its rationale, alternatives, negative guarantees, durable/wire semantics, ownership boundary, security rule, or reintroduction condition is likely to guide a future change. Length does not matter.
- **Implemented — archive:** archive a note when the shipped decision is complete and its body is unlikely to guide future work, such as one-off UI chrome, a narrow adapter, a minor closed bug, superseded implementation detail, or process history whose current behavior is obvious elsewhere.
- **Implemented — delete:** delete a note that only records a small UI adjustment or a purely mechanical change.
- **Proposed — never archive:** keep a live proposal active. If a plan absorbed it or another decision superseded it, record its disposition in the disposition record and delete it directly; never move it to `rejected/`. If it was declined for reasons that still warn against a tempting mistake, reject it with an honest reason and satisfy the rejected lifecycle format.
- **Rejected — keep only as a guardrail:** retain a rejection only when the losing proposal remains a tempting, meaningful mistake and the note explains why it loses.
- **Rejected — delete:** delete the note when the rejected idea is obsolete, superseded, no longer plausible, or unlikely to prevent re-litigation. Repair or delete inbound links.

Do not archive toward a quota. Inspect every note in scope, classify analogous groups under one principle, use best judgment for close cases, and record genuinely borderline decisions for the handoff.

## Calibration examples

- **Keep:** `.agents/notes/implemented/architecture/2026-12-09-super-mode-hardening.md` stays active because its rejected alternatives and security boundary (no host-side sandbox, no self-approval) still constrain a future execution-policy change; `.agents/notes/implemented/testing/2026-11-13-versioned-e2e-harness.md` stays active because the rejected fake-provider-plugin option still warns against coupling tests to DSH internals, even though the current contract lives in docs.
- **Archive:** `.agents/notes/archived/process/2026-11-13-executable-test-lanes.md` moved because the old global coverage thresholds and `test:coverage` command were superseded by per-file owner-map gates now stated in `docs/testing.md`; `.agents/notes/archived/architecture/2026-11-05-m0-api-probe.md` moved because the probe's run/status and `cowork_probe` surface were retired and the remaining constraints live in code and docs.
- **Delete:** this repository's archive batch had no implemented note that only recorded a small UI adjustment or a mechanical change, so it has no real deletion example.

## Archive one implemented note

1. Move the single file from `implemented/<class>/` to `archived/<class>/`; `implemented` is deliberately absent from the archive path and there is no Chinese counterpart or sidecar to move.
2. Make no body edits. Insert only `Archived: YYYY-MM-DD` immediately below `Status: implemented`, using the archival date.
3. Search for inbound links from active prose. Redirect them to current authority, retarget them to the archived path only when the historical snapshot is intentionally cited, or delete them. Never verify or repair links out of the archived note.
4. Run `node tools/archived-notes.mjs --write`. Its append-only mode first proves every existing seal still matches, then adds only the new file hash. Run the normal verifier afterward with `node tools/archived-notes.mjs`.

After a note is sealed, never edit, move, reformat, or delete it. Archived notes remain valid inbound-link targets but are historical snapshots, not authority for current behavior. Documentation gates skip archived sources, including their outbound links.

## Validate and report

Run the archive verifier's focused test, `node tools/archived-notes.mjs`, `npm run check:repo-rules`, and `npm run check:rules-self-test`; select any additional evidence through [pre-push-checks](../pre-push-checks/SKILL.md).

Report implemented notes kept, archived, and deleted; rejected notes kept and deleted; proposed notes deleted by disposition or rejected if any; and every genuinely borderline case with its word count and chosen outcome. Do not claim archived outbound links are valid: the archive verifier intentionally never checks them.
