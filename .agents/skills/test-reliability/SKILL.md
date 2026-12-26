---
name: test-reliability
description: Use when adding, changing, or reviewing a test or fixture that can fail nondeterministically under the repository's worker pool, shared host resources, clocks, process-global state, subprocesses, network listeners, or asynchronous teardown, or when investigating a flaky test; use failure-triage for the eight-class diagnosis and pre-push-checks to select outgoing commands.
---

# Reliable tests

Build and review tests for the repository's real execution topology, not only for a quiet single run on a developer machine. This skill owns isolation and reliability decisions; it links the test-tier policy instead of repeating it and leaves failure classification to [failure-triage](../failure-triage/SKILL.md).

## Read the owning rules

- Use [docs/testing.md](../../../docs/testing.md) for tiers, determinism, flake policy, coverage ownership, and evidence selection.
- Use [tests/AGENTS.md](../../../tests/AGENTS.md) for the conventions shared by every test under `tests/`, including mock boundaries and mirroring source paths.
- Read [scripts/lanes/test-coverage.mjs](../../../scripts/lanes/test-coverage.mjs) when the worker count, per-file process, or coverage report affects the test.
- Use [test-gaps](../test-gaps/SKILL.md) when the question is a coverage gap, survivor, or mutation timeout, and [pre-push-checks](../pre-push-checks/SKILL.md) after the design is sound to select outgoing validation.

## Model the execution topology

Assume these layers can overlap unless the active configuration proves otherwise:

1. Tests inside one file. The `node:test` runner executes top-level tests sequentially by default, so overlap inside a file exists only when the test creates it.
2. Separate test files. `scripts/lanes/test-coverage.mjs` runs every `*.test.mjs` in its own child process through a bounded worker pool (`--jobs`, `COVERAGE_JOBS`, or `min(cpus - 1, 6)`), and `node --test` also isolates files in separate processes.
3. Independent repository-gate processes in one job, and other CI jobs whose runners share one host.

Process isolation does not isolate host ports, predictable filesystem paths, external services, sockets, or inherited child processes. For every acquired resource, identify its owner, atomic allocation mechanism, observable readiness signal, registered cleanup, and quiescent completion signal.

Do not serialize an entire suite merely because one fixture lacks isolation. Narrow the exclusive scope or change the resource allocation first. Making files run sequentially cannot protect a host resource from another process, job, or runner.

## Allocate resources atomically

Use the resource owner's allocator instead of checking availability and claiming it later.

- Bind network fixtures to loopback with `listen(0)` and read the assigned address only after the server reports that it is listening. Never scan for a free port and bind it later.
- Create private per-test temporary roots with `mkdtemp` or `mkdtempSync`; do not acquire predictable shared paths.
- Give shared databases, sockets, sessions, and output locations unique per-test namespaces.
- Use exclusive creation where a path must not already exist.
- Keep stable recorded identifiers separate from ephemeral transport addresses. Translate inside the fixture instead of forcing the live resource to use the recorded value.

Literal paths and URLs used only as parser inputs or expected values are not acquired resources. Do not rewrite them merely because they look fixed.

## Contain process-global state

Treat `process.env`, `cwd`, fake timers, locale and timezone, module mocks, registries, console hooks, `globalThis`, and global `fetch` interception as exclusive mutable resources.

Prefer an injected dependency or an instance-local adapter. When mutation is required:

- capture whether the original value was absent or present;
- restore that exact state;
- register restoration immediately;
- use `try`/`finally` around the smallest mutation scope;
- keep an `afterEach` fallback from `node:test` when failure before the local `finally` is plausible;
- intercept the narrowest exact request or call that the fixture owns.

`node:test`'s `mock.timers` is experimental in Node 22; use it only with explicit restore/reset in the same scope, or inject the clock instead.

## Respect platform-owned semantics

CI runs on Linux (`ubuntu-latest`, `ubuntu-24.04`) and self-hosted macOS runners (`heavy`, `mutation`); no workflow configures a Windows job. The heavy and visual runs documented in [docs/testing.md](../../../docs/testing.md) and [docs/heavy-run.md](../../../docs/heavy-run.md) use macOS (darwin), and a value the operating system owns does not always come back the way a test wrote it.

- Writing a value back is safe only when the assertion tolerates the write-back failing. Restoring a file's `mtime` to prove that a fingerprint invalidates anyway holds everywhere; restoring it to prove that a record stays valid assumes a lossless round trip, which filesystem timestamp precision (for example NTFS's 100-nanosecond ticks) does not guarantee. When the assertion depends on the restoration, take the expected value from a fresh read rather than from the remembered one.
- Where a case depends on an operating-system rule such as POSIX permissions or signals, skip it explicitly on that platform with the reason rather than weakening the assertion everywhere.

Prefer an observation that holds on every platform. When a case genuinely cannot, exclude it on that platform explicitly.

## Budget timeouts against the gate

The unit gate bounds each test file's child process at 300,000 ms and kills it with `SIGKILL` (`TEST_FILE_TIMEOUT_MS` in `scripts/lanes/test-coverage.mjs`). `node:test` also accepts a per-test or per-describe `{ timeout }` option and the runner accepts `--test-timeout`; in Node 22.22.1 a per-test timeout smaller than the runner timeout fires first, while a larger per-test value does not extend the runner cap. Keep a tighter timeout only with the reason it is tighter.

Hooks (`before`, `beforeEach`, `afterEach`, `after`) run outside the test body's `{ timeout }` in Node 22.22.1, so a slow hook is bounded by the per-file process timeout, not by the test's timeout. Do not set a body timeout so low that a contended hook or setup turns into a test failure.

Where a timeout is the subject, keep the outer wait far larger than the timeout under test. A case proving that a 20 ms deadline fires must not race the harness's own wait, or load decides which deadline reports first.

## Synchronize on state

A fixed sleep is not evidence that setup completed or cleanup settled.

- Wait for an explicit readiness event, handshake, state transition, owned promise, or externally observable condition.
- Use deferred promises or barriers to place a race at a deterministic point and prove the relevant operations overlap.
- Use a timeout only to bound a wait, never as the condition that makes the assertion correct.
- Do not assert scheduler-dependent ordering unless that ordering is the product behavior under test.
- When time itself is the subject, inject or fake the clock and always restore real timers.

## Dispose to quiescence

Register cleanup immediately after acquisition so assertion failures also release the resource. Cleanup stops new callbacks or requests, detaches listeners, restores global hooks, terminates owned work, and awaits child exit, server close, worker termination, or the equivalent completion signal.

Calling `abort()`, `close()`, or `kill()` without awaiting the owned completion signal is incomplete teardown. When late completion is possible, prove that disposal prevents it from mutating another test.

## Prove the intended regression

- Observe an ordinary regression fail before the fix when practical.
- For a new static or corpus guard, temporarily introduce the rejected case and observe the intended failure.
- For a race, use barriers to prove overlap; repeated execution alone is not a race test.
- For ports, sockets, shared paths, subprocesses, or other host resources, run independent test processes concurrently when cross-process isolation is part of the fix.
- Where a fixture spawns with its own deadline, assert that no signal or timeout ended the child before asserting its exit status, so a killed child reports as a timeout instead of as a status mismatch.
- Verify external state, events, files, logs, exits, or disposal instead of trusting the component's self-report.

Stress runs supplement a deterministic regression; they do not replace one.

## Reject flake-masking fixes

Do not present these as root-cause fixes for deterministic local tests:

- increasing a timeout without identifying the awaited state;
- adding retries;
- making all files serial;
- swallowing an error or unhandled rejection;
- weakening an assertion;
- normalizing away unstable behavior;
- adding a sleep before cleanup or assertion.

Retries remain valid only for documented transient external-provider failures under the [Flake policy](../../../docs/testing.md#flake-policy). Keep that exception at the external boundary.

Restoring a budget is not masking. Raising a suite to the timeout the gate already granted, or sizing a bounded retry to the contention actually measured on the runner, names the awaited work and returns what the gate granted; neither invents headroom around an unexamined wait.

## Diagnose existing flakes

For an existing probabilistic failure, use [failure-triage](../failure-triage/SKILL.md) to freeze the evidence, classify the failure, and reproduce on the smallest topology. A diagnosis-only request remains read-only: report the cause and evidence unless the user also asks for a fix. Do not repeat the eight classes here.

## Validate and report

Run the smallest focused regression for the affected behavior. Add topology-specific evidence only when the change owns that risk:

- global mutation needs restoration evidence;
- lifecycle or subprocess work needs quiescent teardown evidence;
- ports, sockets, or shared paths need concurrent independent-process evidence;
- a new guard needs a negative control.

Before a push, use [pre-push-checks](../pre-push-checks/SKILL.md). Report exact commands and observed results, including the worker count or test file used; do not describe retries, skipped tests, or pending CI as passing.
