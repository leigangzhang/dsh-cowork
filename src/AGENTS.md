# src/ rules

Rules that hold only when changing code under `src/`. Always-loaded rules are in [AGENTS.md](../AGENTS.md); the layers, lifecycle, and new-behavior map is [docs/architecture.md](../docs/architecture.md). Read the map first, then the touched subsystem's page under `docs/subsystems/`.

## Composition

`app/` assembles the plugin (config, store, tool registration); `platform/` adapts host facilities; `store/` is the sole writer of `.dsh-cowork/` and owns the schema and migration; `domains/` holds pure rules and flows; `tools/` implements the `cowork_*` tools; `panel/` owns HTTP routes and wire types; `client/` is the browser panel; `dev/` holds dev-only surfaces. Entering `domains/plan/`, `domains/document/`, `store/`, or `platform/` starts with its directory README.

New behavior belongs to the layer named in [docs/architecture.md](../docs/architecture.md#extension-points-where-new-behavior-goes). A cross-subsystem change updates that page; a subsystem change updates its `docs/subsystems/<name>.md`.

## Rules

- **Registrations are effects.** Tools, routes, presets, listeners, prompt sections and panel ports must be owned by a `ctx.effect` disposer; a registration is not complete until teardown is proven ([src/app/apply.ts](./app/apply.ts)).
- **Config is explicit.** Deployment-varying values are validated `Config` fields, not hidden defaults inside operations ([src/app/config.ts](./app/config.ts)).
- **Host public extension points only.** Do not modify host source or depend on private fields; a missing host capability gets a budget and a known issue, not a fake abstraction.
- **Validate at trust boundaries.** Parsers, files, tool JSON, wire input, subprocesses and external APIs are untrusted and get runtime validation; typed same-process values trust TypeScript instead of adding redundant checks.
- **Errors stay owned.** Do not swallow failures; an expected tool failure carries a stable code and actionable context ([src/platform/tool-model.ts](./platform/tool-model.ts)).
- **One home per exported name.** A runtime or type export needs a cross-module consumer, a reviewed entry in [tools/export-baseline.json](../tools/export-baseline.json), or it stays module-private; a re-export needs a consumer.
- **Type safety and text.** Everything compiles under `strict: true`; an `any` states why narrowing is infeasible. JSDoc states the contract of every module and non-obvious export. Comments keep behavior, failure, timing and ownership, and link the rationale — not a reasoning transcript ([prose-standard](../.agents/skills/prose-standard/SKILL.md)).
- **Code health is executable.** Exports, stale names, ignored-evidence links, budgets, architecture and `noUnused*` are gates in `npm run check:repo-rules` / `dev:clean-check` / `typecheck`. Complexity runs on fallow: ceilings are cyclomatic 20, cognitive 15, CRAP 30 and 60-line units; a function gaining 5+ lines is worsened even under a ceiling. Keep introduced and worsened findings at zero: `npm run dev:fallow-audit -- --base <verified-base>` reports them, `npm run dev:fallow-health` checks [tools/fallow-health-baseline.json](../tools/fallow-health-baseline.json), and `npm run gates -- pr` runs the same audit as the report-only `code-health` lane while the hosted job blocks on the same counters. A baseline refresh is its own maintenance PR; a rule that bends gets a narrow, justified exception. Files stay under 50 KB (30 KB warning), functions under 200 lines, nesting at most 4.
- **Client UI.** Load [client-ui-write](../.agents/skills/client-ui-write/SKILL.md) before a visible change; a UI review loads [client-ui-review](../.agents/skills/client-ui-review/SKILL.md). Styles are CSS string constants injected once per screen; no component library, Tailwind, or runtime CSS-in-JS.
- **Presets and prompts are product surface.** A persona, tool description, or error-text change updates its test and the owning document.
- **Prefer owned code.** Add a dependency only when it removes more owned code and tests than it creates; record the reason and install no tool globally.
- **Docs accompany code.** A code change updates its owning README, JSDoc, and `docs/subsystems/` page in the same change; a mechanically checkable invariant becomes part of `npm run check:repo-rules` or the owning test.

## Verification

The `source`, `browser`, and `code-health` surfaces in [tools/workflow.json](../tools/workflow.json) own the evidence set; select it with [pre-push-checks](../.agents/skills/pre-push-checks/SKILL.md). `lib/` is gitignored build output — run `npm run build` before packaging or test-host-smoke.
