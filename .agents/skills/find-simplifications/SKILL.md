---
name: find-simplifications
description: Use when looking for dead, duplicated, speculative, or over-maintained behavior in dsh-cowork code, tests, configuration, scripts, or documentation, or when assessing a proposed deletion
---

# Find evidence-backed simplifications

Look for removable maintenance obligations, not for a target number of deleted lines. A candidate counts only after its producer, consumer, failure semantics, and lost capability are understood.

## When to use

Use for a simplification survey, a legacy-code cleanup proposal, or an assessment of someone else's deletion proposal. Do not treat a survey as permission to implement every candidate; substantial candidates need a proposal and the owning review.

## How

1. **Establish scope and constraints.** Read [AGENTS.md](../../../AGENTS.md), [docs/testing.md](../../../docs/testing.md), and the relevant implemented notes. Confirm the current product requirements first, then separate them from historical development leftovers.
2. **Prove reachability across the repository.** Start with a search for the exact symbol, property reads and writes, discriminants, event and protocol strings, config keys, and both `.method(` and `method(` forms, then read the matches. Cover the categories that can make behavior reachable:
   - product entry points: the package entry, application and router, registered tools, panel routes, and client entry;
   - packaging and loading manifests: `package.json` (`exports`, `files`, `dsh`), the bundle patch it references, and build scripts;
   - runtime scripts and configuration: repository scripts and tools, CI workflows, and orchestration or agent profiles;
   - durable data and protocol: stores including migrations, protocol definitions, and existing workspace data directories;
   - dynamic registration: manifest-driven mounts, generated catalogs, plugins, presets, profiles, and public extension points.

   Derive the actual locations from `package.json`, the files it references, and the registrations in the current code rather than assuming a directory name. Classify examples and fixtures by their actual entry point rather than their directory name. Tests and declarations can prove a contract without proving a shipped producer or a product consumer. A clean `npm run dev:fallow-audit` or `npm run dev:fallow-health` result, or the absence of an in-repository call, does not mean an item can be deleted: manifest-driven loading, generated outputs, and public extension paths can still be intentional consumers.
3. **Ask what obligations are removable.** Requirements, checks, and notes introduced by the code under review are design choices to assess, not independent evidence that their distinctions are necessary. These questions guide discovery:
   - **Does a declared feature have a complete effect path?** Trace producer, transformations, provider or endpoint support, and observable result. A field copied everywhere may still have no setter, no reader, or only implementations that reject it. For CLI and configuration pass-throughs, follow authoritative reads and precedence to find forwarded values that are shadowed before use. Search constructors and discriminant emitters as well as callers.
   - **Which distinctions change a consumer's action?** First ask whether the distinction, field, or adapter is needed at all. Trace existing source fields and discriminants through their emitters and authorization or capability checks before adding a transport-specific marker; a broad envelope category need not have the source field's meaning. Consider deleting a distinction separately from relocating its declaration, and state which inputs or capabilities each alternative admits. Several internal states may require one model-facing status or one usable identifier. Preserve required authorization, residency, durability, and ownership behavior; remove public distinctions that only invite an unusable choice.
   - **Could a smaller explicit behavior remove the subsystem?** Fixed intervals, caller-supplied time zones, or reported activation failure can eliminate generalized calendars, persisted defaults, or automatic rollback. Name the capability given up and the machinery deleted. A production caller makes this a behavior decision, not an automatic rejection; implementation must remain within the user's authorization.
   - **Can a consumer read the authoritative value when needed?** Look for copied histories, promotion ledgers, invalidation events followed by reads, and feature caches beside a shared projection stream. Derivation or reuse may delete subscriptions, retained data, stale-response handling, and recovery paths together. Establish the required time of observation first.
   - **Is composition being mistaken for policy?** Optional service presence, a provider method, or a sibling tool can express availability without deciding deployment behavior. Explicit configuration or a caller-intent operation may remove registries and dependency checks. Preserve distinct operations when their ownership or completion timing differs.
   - **What owns the complete maintenance cost?** Trace duplicate entry trees, demo launchers used by products, and helper scripts or installation code with their own upgrade lifecycle. For required behavior, compare existing producer/consumer extension points with changes to distant core or shared type declarations. Compare the entire removed system with the replacement, including residual glue; moving an unnecessary concept closer to its owner or adding a gate to keep duplicate definitions equal does not remove its maintenance cost.
4. **Check compatibility and ownership.** Preserve durable/wire formats, failure reporting, cancellation, cleanup, security checks, and third-party extension points unless the proposal explicitly gives up that capability. Moving complexity to another owner is not a reduction.
5. **Record the candidate and its trade-off.** For each candidate record the current owner, the effective producer and consumer paths, what is deleted, what remains, the capability and compatibility effects, and the strongest reason to retain it. Classify the conclusion as one of:
   - removal of unreachable or unread behavior;
   - a narrower public or product behavior with the loss stated;
   - a protected obligation or insufficient evidence.

   Reject a candidate when it breaks a retained obligation, merely relocates the same complexity, or has no meaningful reduction. Read rejection reasons at the level of the proposed change: a stale or partial inventory does not settle every independent item. Refresh the evidence before re-proposing an item. For a substantial candidate, write a proposal with Problem, Proposal, Alternatives considered, Acceptance criteria, and Risks. State who consumes the replacement. Small local cleanups belong in an actionable TODO/FIXME comment, not a standalone record.
6. **Validate the removal.** Run the owning tests and coverage; for behavior changes also run the real host smoke or E2E run. Confirm no generated, documented, or model-visible contract still references the removed item.

## Verification

- The proposal or PR names concrete producer/consumer evidence and the exact maintenance cost removed.
- Each candidate records its owner, producer and consumer paths, deleted and retained behavior, capability and compatibility effects, strongest reason to retain it, and one of the three conclusions in step 5.
- Targeted tests, coverage, and the real entry path pass after deletion.
- No durable data, wire format, public command, security check, or documented extension path is silently broken.
- `npm run check:repo-rules` and any affected `npm run test:host-smoke` or E2E lane produce recorded results.

## Anti-patterns

- Equating “no local callers” with “safe to delete.”
- Treating a test, declaration, or note as a product consumer.
- Treating a clean `npm run dev:fallow-audit` or `npm run dev:fallow-health` report as proof that nothing uses the item.
- Scoring a simplification by line count or by the number of candidates.
- Adding a permanent gate merely to keep two duplicate definitions equal.
- Deleting a public or durable contract without recording the lost capability.
- Moving the same complexity behind a new adapter or “owner” and calling it a reduction.
- Treating an old screenshot, unused fixture, or archived note as current authority.
