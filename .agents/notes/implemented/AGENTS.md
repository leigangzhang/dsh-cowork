# AGENTS.md — Implemented Agent Notes

Implemented Agent Notes describe shipped decisions. Follow the [root instructions](../../../AGENTS.md), [documentation standard](../../../docs/AGENTS.md), and [Agent Note format](../README.md#the-file-format).

## Keep an implemented Agent Note current with what actually shipped

Keep paths, symbols, defaults, and mechanisms current in the same change that alters them. Rewrite stale facts in place; do not append change history.

When a shipped note is unlikely to guide future work, archive it through the [archive-agent-notes](../../skills/archive-agent-notes/SKILL.md) workflow instead of continuing to maintain it.

### This is not a license to rewrite the decision

Facts may be corrected in place; the decision itself may not be rewritten — a changed decision gets a new record cross-linked with the old one.
