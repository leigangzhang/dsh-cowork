# Platform layer

This directory adapts DSH host facilities for the domain layer: sessions, workspaces, presets, prompts, guards, wait/approval seams, artifact file ports and events, and the plan runtime with its session host, topic directory, ticker, publisher, and merge host. It owns host-facing state and registration seams, not domain rules, on-disk formats, tool registration, or browser UI.

## Source map

| File | Responsibility |
|---|---|
| [annotation-prompt.ts](annotation-prompt.ts) | Annotation delivery marker, browser parser, and the structured message dispatchers receive. |
| [artifact-dispatch.ts](artifact-dispatch.ts) | Batches user comments into a topic prompt and tracks dispatch state. See [dispatch and disposal](../../docs/subsystems/artifact.md#边界). |
| [artifact-events.ts](artifact-events.ts) | Project event hub and SSE response for the work-item surface. |
| [artifact-files.ts](artifact-files.ts) | Filesystem adapter for registered work-item files. |
| [artifact-presence.ts](artifact-presence.ts) | Editing presence tracking and the guard refusing model writes over edited lines. |
| [artifact-runtime.ts](artifact-runtime.ts) | Per-project work-item runtime: store, file port, event hub. |
| [context-cap-guard.ts](context-cap-guard.ts) | Tool guard for the context stop line. |
| [execution-guard.ts](execution-guard.ts) | Tool guard for execution-point rules. |
| [execution-wiring.ts](execution-wiring.ts) | Assembly of the execution-point surface. |
| [github-command.ts](github-command.ts) | Bounded `gh` subprocess behind `cowork_wait`. |
| [llm-port.ts](llm-port.ts) | Host `llm` adapter for the routing model port. |
| [memory-prompt.ts](memory-prompt.ts) | Project-memory and project-status prompt sections registered per agent. |
| [plan-merge-host.ts](plan-merge-host.ts) | Plan merge host over the repository merge lease and `mergeTopicToMain`. |
| [plan-merge-lock.ts](plan-merge-lock.ts) | Host adapter for the plan merge lock. |
| [plan-publisher.ts](plan-publisher.ts) | Panel publisher for the plan layer. |
| [plan-runtime.ts](plan-runtime.ts) | Plan runtime assembly over domain commands and host ports. |
| [plan-session-host.ts](plan-session-host.ts) | Session host over the real DSH host. |
| [plan-ticker.ts](plan-ticker.ts) | Host clock and ticker adapters for the plan layer. |
| [plan-topics.ts](plan-topics.ts) | Plan topic directory and task branch registry. |
| [preset-visibility.ts](preset-visibility.ts) | Hides internal agent presets from the remote roster. |
| [project-memory.ts](project-memory.ts) | Synchronous project-memory read behind the `cowork:memory` prompt section. |
| [project-status.ts](project-status.ts) | Synchronous project read behind the `cowork:status` prompt section. |
| [runtime-context.ts](runtime-context.ts) | Per-session runtime-context line: session, stage, context use, handoff/stop limits. |
| [session-context.ts](session-context.ts) | Reads session context pressure, stage id, and dispatcher marker from host snapshots. |
| [session-slice.ts](session-slice.ts) | Thin adapter over host session and workspace services; owns no state or cache. |
| [session-visibility.ts](session-visibility.ts) | Reviewer session lifecycle: create, archive, and list. |
| [topic-events.ts](topic-events.ts) | Topic lifecycle driven by the host session event stream. |
| [wait-ports.ts](wait-ports.ts) | One finished `gh` invocation; a non-zero exit is still a value. |
| [workspace-repair.ts](workspace-repair.ts) | Startup repair for a lost Cowork workspace record. |
| [tool-model.ts](tool-model.ts), [presets.ts](presets.ts), [capabilities.ts](capabilities.ts), [tool-runtime.ts](tool-runtime.ts), [tool-access.ts](tool-access.ts), [tool-visibility.ts](tool-visibility.ts), [plan-tools.ts](plan-tools.ts) | Tool-surface files owned by the L8 work: model, presets, capabilities, shared runtime, admission, visibility, and the plan tool bridge. |

## Entry points

- [plan-runtime.ts](plan-runtime.ts) — plan runtime assembly and service registration.
- [execution-wiring.ts](execution-wiring.ts) — execution-point wiring.
- [artifact-runtime.ts](artifact-runtime.ts) — work-item runtime.
