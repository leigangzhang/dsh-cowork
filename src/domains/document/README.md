# Document domain

This directory owns work-item documents and their editing flows: projections and commands, comments and suggestions, text anchors, Markdown tools, decision records, generated documents, project memory views, activity entries, and the artifact studio. It depends only on `src/protocol/` and plan-domain types; it does not own persistence, HTTP routes, browser UI, or host adapters.

## Source map

| File | Responsibility |
|---|---|
| [activity.ts](activity.ts) | Builds the right-panel activity feed entries from the event log; append-only and read-only. |
| [canvas-scene.ts](canvas-scene.ts) | Parses, normalizes, edits, and three-way merges Excalidraw scene JSON. |
| [decision.ts](decision.ts) | Decision-record lifecycle, classes, and fixed skeleton. |
| [delivery.ts](delivery.ts) | State of a delivery record. |
| [diagram-map.ts](diagram-map.ts) | Maps Mermaid source lines to Pele SVG element ids and back. |
| [document-projection.ts](document-projection.ts) | Folds the event log into a work-item projection. |
| [document-tool.ts](document-tool.ts) | `cowork_document` handling: suggestions and comment replies. |
| [document.ts](document.ts) | Work-item projection and commands. |
| [generated-docs.ts](generated-docs.ts) | Read-only generated documents: plan text, patch diff, task contract, handoff. |
| [index.ts](index.ts) | Domain entry; depends only on protocol and plan types, not the host. |
| [markdown-tools.ts](markdown-tools.ts) | Pure text helpers for Markdown editing enhancements. |
| [project-memory.ts](project-memory.ts) | `ProjectMemoryView` for `GET /memory` and add-rule/add-agreement commands. |
| [studio-export.ts](studio-export.ts) | Exports diagrams and canvases into the studio and asset library. |
| [studio.ts](studio.ts) | Artifact studio and work-item stages. |
| [text-anchor.ts](text-anchor.ts) | Pure text anchors and suggestions. |

## Entry points

- [index.ts](index.ts) — public domain entry.
- [document.ts](document.ts) — work-item projection and command boundary.
