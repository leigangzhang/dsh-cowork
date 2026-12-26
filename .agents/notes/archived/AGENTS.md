# AGENTS.md — Archived Agent Notes

Archived Agent Notes under the kind directories are frozen historical snapshots, not current authority. Never edit, reformat, repair, delete, or move a sealed file; use an active Agent Note or current documentation for new decisions and facts.

The archival change may only relocate one file from `implemented/<class>/` to `archived/<class>/`, insert an `Archived: YYYY-MM-DD` line immediately below its `Status: implemented` line, and repair or delete inbound links. Do not inspect, verify, or repair links out of archived notes.

Run the [archive-agent-notes](../../skills/archive-agent-notes/SKILL.md) workflow and append new artifact hashes with `node tools/archived-notes.mjs --write`. The normal verifier rejects changed or missing sealed artifacts, unknown kind folders, and invalid archive metadata.
