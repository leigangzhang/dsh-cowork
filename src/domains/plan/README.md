# Plan domain

This directory owns the pure rules and flows of the plan layer: planning, scheduling, routing, task state, dispatch rounds, the message bus, watchdog reconciliation, merge permits, plan patches, and observation. It depends only on `src/protocol/` and its own ports; host capabilities arrive through [ports.ts](ports.ts), and persistence stays in the store layer. It does not own tool registration, host adapters, or on-disk writes.

## Source map

| File | Responsibility |
|---|---|
| [approval-tracker.ts](approval-tracker.ts) | Folds approval asked/decided events and host restarts into observed pending approval state. |
| [bus.ts](bus.ts) | Message bus: the channel for all messages between sessions. |
| [contract-text.ts](contract-text.ts) | Delivery body text the router sends to a topic session. |
| [dispatch-round.ts](dispatch-round.ts) | Joins scheduler and router into one round of events and deliveries. |
| [errors.ts](errors.ts) | Core error types for illegal transitions, projection mismatches, and rejected commands. |
| [inbox-resolve.ts](inbox-resolve.ts) | Inbox operations behind `POST /inbox/:itemId/resolve`. |
| [index.ts](index.ts) | Domain entry; depends only on the protocol package, not the host. |
| [interjection.ts](interjection.ts) | User mid-run interjection classification, execution, and withdrawal. |
| [merge-flow.ts](merge-flow.ts) | Connects merge permits into the task completion flow. |
| [merge-permit.ts](merge-permit.ts) | Decides whether a topic may merge a task's changes under the merge lock. |
| [notifications.ts](notifications.ts) | Inbox notification count and notification stream. |
| [orchestrator.ts](orchestrator.ts) | Connects dispatch rounds, task reports, and review results to ports. |
| [paths.ts](paths.ts) | Write-set comparison helpers. |
| [plan-observe.ts](plan-observe.ts) | Plan list, Gantt, DAG, and run observation data. |
| [plan-patch.ts](plan-patch.ts) | Applies a `PlanPatch` to a plan and reports problems and approval needs. |
| [plan-projection.ts](plan-projection.ts) | Folds protocol events into plan projections. |
| [plan-propose.ts](plan-propose.ts) | Whole-plan proposals from the planner through `cowork_plan`. |
| [plan-store.ts](plan-store.ts) | Commands and snapshots over the plan event log. |
| [plan-submit.ts](plan-submit.ts) | Patch and plan submission plus proposal approve/reject. |
| [plan-timeline.ts](plan-timeline.ts) | Gantt intervals, deadlines, token timeline, session observation, and deadline commands. |
| [plan-tool.ts](plan-tool.ts) | `cowork_plan` command handling into the plan store. |
| [plan-validate.ts](plan-validate.ts) | Deterministic validation of plan drafts. |
| [policy-check.ts](policy-check.ts) | Checks plan rules with checks against session tool-call records and writes policy violations. |
| [ports.ts](ports.ts) | Host-facing capability ports; core code depends only on ports. |
| [reconcile.ts](reconcile.ts) | Startup and watchdog-tick reconciliation. |
| [replan.ts](replan.ts) | Incremental planner brief for replanning and notifications after a patch. |
| [router.ts](router.ts) | Routes a reserved task into a suitable session. |
| [run-params.ts](run-params.ts) | Project defaults and per-plan overrides for run parameters. |
| [runtime-view.ts](runtime-view.ts) | `RuntimeView` for `GET /runtime` and runtime SSE events. |
| [scheduler.ts](scheduler.ts) | One scheduling round: ready set, hard constraints, ordering, reservation. |
| [session-inspect.ts](session-inspect.ts) | Scans topic session tool-call records for bad patterns. |
| [task-report.ts](task-report.ts) | `cowork_task_report` handling: event, result to topic, master wakeup. |
| [task-state.ts](task-state.ts) | Task transition predicate; the transition table is in the protocol package. |
| [watchdog.ts](watchdog.ts) | Compares expected and observed session/task state per tick and emits signals only. |

## Entry points

- [index.ts](index.ts) — public domain entry.
- [ports.ts](ports.ts) — host capability contracts.
