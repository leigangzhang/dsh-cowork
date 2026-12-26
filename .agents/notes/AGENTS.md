# AGENTS.md — Agent Notes

Agent Notes are durable proposals and decision records that preserve rationale, alternatives, consequences, and required verification. Follow the [documentation standard](../../docs/AGENTS.md) and the [Agent Note rules](README.md).

**Every new Agent Note triggers a supersession check.** Search the active tree for older notes covering the same decision or mechanism, classify any full or partial supersession with the [archive-agent-notes](../skills/archive-agent-notes/SKILL.md) workflow, and archive every qualifying implemented note in the same PR. Keep partial supersessions active and cross-linked. A proposal absorbed by a plan or superseded by another decision is recorded in its disposition record and deleted directly, not moved to `rejected/`.
