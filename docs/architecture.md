# Architecture

`dsh-project-cowork` is a DSH host plugin plus a browser panel. It turns a user request into topic sessions, isolated work items, review requests and a visible delivery record. Product scope and milestones belong to the current plan; this page gives only the cross-subsystem behavior map: what it is made of, which layers a request passes through, where state lives, and where new behavior belongs. The complete reference for one subsystem is in [subsystems/](subsystems/README.md).

## Composition

| Layer | Entry | Behavior it owns |
|---|---|---|
| Plugin assembly | [src/app/apply.ts](../src/app/apply.ts) | reads config, builds the store and panel port, registers tools/presets/prompt sections/panel routes, and attaches every registration to a disposer |
| Configuration | [src/app/config.ts](../src/app/config.ts) | `Config` fields, the single default table `CONFIG_DEFAULTS`, and `normalizeConfig` |
| Tools | [src/app/tools.ts](../src/app/tools.ts) → [src/tools/](../src/tools/) | registration order of the twenty-nine `cowork_*` tools and their domain implementations |
| Protocol | [src/protocol/](../src/protocol/) | frozen wire types, task/plan state tables, and the event catalog; a contract leaf that imports no other layer |
| Domain model | [src/domains/](../src/domains/) | pure rules and flows for [routing](../src/domains/routing/), [topic](../src/domains/topic/), [review](../src/domains/review/), [isolation](../src/domains/isolation/), [artifact](../src/domains/artifact/), [notices](../src/domains/notices/), [memory](../src/domains/memory/), [requests](../src/domains/requests/), [context](../src/domains/context/), [plan](../src/domains/plan/README.md) (plans, scheduling, routing, watchdog, message bus), [document](../src/domains/document/README.md) (documents, annotations, suggestions, studio) |
| Persistence | [src/store/](../src/store/) ([source map](../src/store/README.md)) | sole writer of `.dsh-cowork/`, index and review/inbox/notice/artifact files, schema and migration, plus the plan event log, KV, and attachment stores |
| Host adapters | [src/platform/](../src/platform/) ([source map](../src/platform/README.md)) | sessions, workspaces, presets, tool runtime, memory, status and annotation prompt sections, the per-step runtime-context line, the context-cap and execution-point tool guards, the wait/approval seams, artifact events and file ports, and the plan runtime, session host, topic directory, ticker, publisher, and merge host |
| Panel HTTP | [src/panel/](../src/panel/) | Exact Fetch routes for work items and artifacts plus the V0.7 plan, memory, notification, timeline, document, annotation, suggestion, studio and attachment routes under `/api/cowork`; the `GET /events` SSE stream; same-origin fence, host-auth session-to-project membership, error envelope and wire types; heavy client engines load on demand from chunks |
| Front end | [src/client/](../src/client/) | sidebar entry, topic page, inbox, work-item View tabs, Markdown reading and annotation, style tokens |
| Presets and prompts | [src/platform/presets.ts](../src/platform/presets.ts), [memory-prompt.ts](../src/platform/memory-prompt.ts), [annotation-prompt.ts](../src/platform/annotation-prompt.ts) | the three runtime presets `cowork-master`, `cowork-topic`, `cowork-reviewer` and three system-prompt sections (`cowork:memory`, `cowork:status`, `cowork:annotation`) |
| Shell | [package.json](../package.json), [cordis.patch.yml](../cordis.patch.yml) | package manifest, host compatibility range, client entry and bundle patch |

## Path of one request

1. **Assembly.** The host calls `apply` when it loads the plugin: validate and normalize config, prepare the port that builds `ProjectStore` from the repository root, register panel routes, tools, presets, the memory, status and annotation prompt sections, the per-session runtime-context line, and the execution-point guard; `enableDevRoutes` opens an additional loopback health route. Every registration is owned by a `ctx.effect` disposer, so reload and unload cannot leave a half-registered state.
2. **Routing.** The user states a request in the `cowork-master` session; master calls `cowork_route`. The plugin selects an existing topic or creates one using the third-layer model fallback and deterministic rules; the focus topic in `index.json` (`masterFocusTopicId`) only adds one point to a structured candidate, and a new topic needs a master-supplied title and scope. A topic is a native DSH session (`sessionController.create`) on the `cowork-topic` preset.
3. **Execution.** The topic session does the work in its own session. When isolation is needed it creates a work item: a clone at `.dsh-cowork/workitems/<id>` plus a `cowork/<id>` branch; when it is not needed the work runs in the shared tree. A work-item state moves only from `active`/`reviewing` to `merged` or `abandoned`.
4. **Review.** The topic calls `cowork_review_request`; the plugin writes `reviews/<topicId>-<requestId>.json`, creates an independent `cowork-reviewer` session (without file-write tools) and hands it the review brief. The verdict returns to the plugin and the topic; `needs_revision`/`reject` enter the inbox or the notice ledger. Before `pass`, `cowork_checkout_merge` refuses to merge. Accepted work then merges into `main` under the tool's preconditions (main checked out, clean work tree, reviewed head, passed gate); the plugin never commits directly to `main` and any other target is refused.
5. **Visibility.** Panel routes read state from the same store, not from session events; the browser sends only `sessionId`, and the project root is resolved from the host session cwd. Writes are serialized by a single lock: `ProjectStore` holds `.dsh-cowork/.write.lock` and appends the activity row after commit.
6. **Delivery.** The inbox and topic notices are two ledgers: `inbox.json` records only decisions master must make, `notices.json` records the 1:1 delivery state of each event. A delivery failure changes no business state; it stays in the ledger for replay.

## On-disk surface

All project state lives in `.dsh-cowork/` at the repository root; processes share it through this directory, not through conversation history. Authoritative fields and definitions are in [subsystems/context.md](subsystems/context.md); write semantics are in [src/store/project-store.ts](../src/store/project-store.ts).

| Path | Content |
|---|---|
| `index.json` | v2 project index: master session, topics, work items, routing focus |
| `activity.jsonl` | bounded event stream (evidence, not a state source) |
| `inbox.json` | master inbox, at most 50 entries |
| `requests/<requestId>.json` | records of the four user request kinds |
| `handoffs/`, `proposals/` | audit files for topic handoffs and decision proposals |
| `notices.json` | delivery ledger of topic notices |
| `reviews/` | pending/verdict records of each review request |
| `workitems/` | isolated work-item clones and branches |
| `artifacts/` | work-item artifacts, comments, attachments and events |
| `memory/` | `constraints.md`, `decisions.md`, `facts.md` |
| `events.jsonl` | plan-layer protocol event log, one `DomainEvent` per line |
| `store-events.jsonl` | storage maintenance audit log (migrations, attachment cleanup, external rewrite detection) |
| `plan-store.json` | integrity markers for `events.jsonl` |
| `kv/` | plan KV documents: `project.json` and `documents/<documentId>.json` |
| `deliveries.json` | plan delivery idempotency ledger |
| `attachments/` | annotation attachment bytes under `<documentId>/<attachmentId>` |
| `backup/` | pre-migration copies under `backup/<fromVersion>/` |
| `.write.lock` | project lock shared by the writes above; `.store-events.lock` serializes storage events separately |

## Extension points: where new behavior goes

| Change | Home | Update together |
|---|---|---|
| New tool or tool parameter | the domain module under [src/tools/](../src/tools/), registered in order by [src/app/tools.ts](../src/app/tools.ts) | `tests/tools/`, [tools/workflow.json](../tools/workflow.json), the matching `subsystems/` page |
| New plan rule, schedule, dispatch, watchdog, or merge behavior | [src/domains/plan/](../src/domains/plan/) | [src/domains/plan/README.md](../src/domains/plan/README.md), `tests/domains/plan/`, the owning `subsystems/` page; a new host capability goes through [ports.ts](../src/domains/plan/ports.ts) |
| New document, annotation, suggestion, or studio behavior | [src/domains/document/](../src/domains/document/) | [src/domains/document/README.md](../src/domains/document/README.md), `tests/domains/document/`, and any panel contract it feeds |
| New plan persisted state or host adapter | [src/store/](../src/store/) or [src/platform/](../src/platform/) | [src/store/README.md](../src/store/README.md) or [src/platform/README.md](../src/platform/README.md), `tests/store/` or `tests/platform/`, the migration drill for persisted fields, and [src/app/apply.ts](../src/app/apply.ts) when an adapter mounts |
| New panel route or wire field | [src/panel/api-contract.ts](../src/panel/api-contract.ts) and the module that registers the route | [src/client/api.ts](../src/client/api.ts), `tests/panel/`, the contract test |
| New preset, prompt section, or runtime context | [src/platform/presets.ts](../src/platform/presets.ts) or the matching `*-prompt.ts` / `*-context.ts`, assembled in [src/app/apply.ts](../src/app/apply.ts) | preset/prompt tests, the compatibility range in `package.json`, the owning `subsystems/` page |
| New execution-point refusal | a synchronous `tools.guard` adapter under [src/platform/](../src/platform/), or a prepended `tools/pre-execute` observer for denials from other listeners; registered in [src/app/apply.ts](../src/app/apply.ts) | the guard test, [subsystems/context.md](subsystems/context.md), and a negative case that shows the refusal fires |
| New wait target or approval action | [src/platform/wait-ports.ts](../src/platform/wait-ports.ts) and [src/tools/wait.ts](../src/tools/wait.ts), or the ledger format in [src/domains/context/approvals.ts](../src/domains/context/approvals.ts) plus its CLI mirror | the tool test, the e2e scenario, [subsystems/context.md](subsystems/context.md), and the owning record |
| New persisted field or file | [src/store/schema.ts](../src/store/schema.ts), [migration.ts](../src/store/migration.ts) and the sole writer | `tests/store/`, the migration drill, the `subsystems/` page |
| New visible interface | [src/client/](../src/client/) and the style owner | load [client-ui-write](../.agents/skills/client-ui-write/SKILL.md) first; write `test:browser` evidence |
| New cross-subsystem behavior | this page | the matching `subsystems/<name>.md`; design intent goes into the current version's `plan/v0.x/design/` |
| New check or evidence surface | [tools/workflow.json](../tools/workflow.json) and the owning tool | a negative case proving the check can fail |

## Boundaries

- **Host public extension points only.** Tool registry, routes, preset registry, session controller, workspace registry, prompt sections and filesystem ports are all exported by the host; the plugin does not modify host source or depend on private fields ([src/AGENTS.md](../src/AGENTS.md)).
- **Source plane and artifact plane stay separate.** [Rule](../tests/AGENTS.md#source-plane-and-artifact-plane); this page lists entry points and extension points, not how that rule is enforced.
- **Topic = native DSH session.** [Rule](../AGENTS.md#hard-rules); the data flow on this page starts from a DSH session.
- **One orchestrator.** [Rule](../AGENTS.md#hard-rules); this plugin owns topics, work items and review, not team orchestration.
- **Local only.** [Rule](../AGENTS.md#hard-rules).
- **One home per fact.** [Rule](AGENTS.md#one-home-per-fact). This page owns the cross-subsystem map; `subsystems/` owns current behavior; `.agents/notes/` owns rationale; `tools/workflow.json` owns evidence.
