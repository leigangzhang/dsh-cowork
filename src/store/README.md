# Store layer

This directory owns the sole writes under the project directory: the project index, requests, inbox, notices, reviews, handoffs, artifacts, and the plan layer's event log, KV documents, attachment bytes, and backups. It owns schema versions, migrations, atomic file replacement, and the project lock; the on-disk layout is in [architecture.md](../../docs/architecture.md#on-disk-surface). It does not own domain rules, host adapters, HTTP routes, or presentation.

## Source map

| File | Responsibility |
|---|---|
| [activity.ts](activity.ts) | Builds validated business activity events; the file layer stays in the project store. |
| [artifact-schema.ts](artifact-schema.ts) | Validation and normalization for every artifact file the plugin writes. |
| [artifact-store.ts](artifact-store.ts) | The only writer of the artifact directory. |
| [atomic-json.ts](atomic-json.ts) | Shared atomic JSON primitives for every store under the project directory. |
| [inbox.ts](inbox.ts) | Merges pending events into bounded delivery batches for the inbox. |
| [migration.ts](migration.ts) | v1 to v2 index migration and the v1 compatibility view. |
| [notice-store.ts](notice-store.ts) | The notice delivery ledger file `notices.json`. |
| [plan-attachments.ts](plan-attachments.ts) | Annotation attachment storage under the attachments directory. |
| [plan-events.ts](plan-events.ts) | Append-only `events.jsonl` and `store-events.jsonl` logs plus the integrity marker. |
| [plan-kv.ts](plan-kv.ts) | Versioned KV documents under the kv directory plus the deliveries ledger file. |
| [plan-paths.ts](plan-paths.ts) | Validates id path segments before joining them under the project directory. |
| [project-store.ts](project-store.ts) | Single writer of `index.json`, handoffs, and reviews, with locking and atomic replacement. |
| [request-store.ts](request-store.ts) | Storage of the Cowork request inbox under `requests/`. |
| [schema.ts](schema.ts) | Index v2 types and pure validation, plus the on-disk bounds. |

## Entry points

- [schema.ts](schema.ts) — on-disk type and validation contract.
- [project-store.ts](project-store.ts) — project index and project-level files.
- [plan-events.ts](plan-events.ts) and [plan-kv.ts](plan-kv.ts) — plan-layer persistence.
