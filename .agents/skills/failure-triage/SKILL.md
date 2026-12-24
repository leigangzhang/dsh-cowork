---
name: failure-triage
description: Use when a check, test, lane, workflow, or gate fails without an explanation in the diff — a timeout, a signal, an empty exit code, an assertion that passes on rerun, or a red build that is green locally — to freeze the evidence, assign one of the eight failure classes, reproduce it on the smallest topology, and choose between a fix, a known-issue entry, and a postmortem.
---

# Failure triage

A failure is a fact about a run, not about a diff. Keep the evidence and the conclusion separate: freeze what happened, name the class, reproduce at the smallest topology that shows the same signature, then decide who owns the fix. This applies to local gates and to CI; the declared checks live in [tools/workflow.json](../../../tools/workflow.json).

## When to use

- A gate or test failed once and passed on rerun, or failed only in CI.
- The failure is a timeout, a signal, `exit null`, an empty result, or an assertion with no product-shaped explanation.
- Several lanes fail together after long or concurrent runs, and the diff does not touch the failing area.
- A spec or invariant check went red on a branch while `main` is green.

Skip it for a deterministic failure whose error message already names the cause; fix that directly.

## How

### 1. Freeze the evidence

Record before rerunning:

- repository, branch, and the full HEAD SHA; for CI also workflow, job, run id, runner labels, and timestamps;
- the owning channel and its ledger entry: exact command, exit code, duration;
- the exact failing test or step and the first stable signature, not the last line of the log;
- whether the failure came from a dirty tree, an isolated worktree, or a clean checkout.

Keep infrastructure messages separate from test output. One passing rerun does not prove an infrastructure fault, and one timeout does not prove a product race. Compare failing and passing runs of the same SHA when possible; when not, verify that the failing test and its configuration are identical across the compared runs.

### 2. Classify into one of eight classes

Classify from the evidence, not from the eventual fix. Use the class that explains the observed signature; add a second class only when an independent fact supports it, and report each fact separately.

| Class | Signature |
|---|---|
| 宿主资源冲突 / host-resource collision | Independent processes or jobs acquire the same port, socket, predictable path, cache, or external namespace. |
| 生命周期不完整 / incomplete lifecycle | Teardown returns before children, workers, streams, servers, or callbacks quiesce; later output appears in another run or test. |
| 进程全局污染 / process-global contamination | The outcome depends on order or on leaked `process.env`, `cwd`, timers, globals, mocks, locale, or module state. |
| 负载敏感同步 / load-sensitive synchronization | A sleep, polling interval, or assumed event-loop turn stands in for observable readiness or completion. |
| 平台/入口差异 / platform or entry-path mismatch | The failure follows an OS, shell, filesystem rule, source/build mode, or executable entry. |
| 产品并发缺陷 / product concurrency defect | The test controls its resources, reproduces deterministically with explicit overlap, and exposes a race in shipped behavior. |
| 外部 provider 瞬时 / external-provider transience | A live API or network boundary owns the failure and it matches that provider's documented retry policy. |
| runner 基础设施 / runner infrastructure | Checkout, dependency download, disk, host process, or runner service fails independently of the command; require direct runner evidence. |

Never merge a timeout, a signal, an exit code, and an assertion into one inferred outcome. When they disagree, list each and keep the unsupported one marked unverified.

### 3. Reproduce on the smallest topology

Start at the owning test file or focused test name, and increase only to the first topology that reproduces the signature:

1. one test process;
2. concurrent test files;
3. several independent processes;
4. the owning repository gate with its configured worker count;
5. separate jobs or runners sharing the implicated host resource.

Match the active config, environment, source/build mode, and platform. Do not add load or widen a production timeout to manufacture a failure. When the signature needs a platform the current host cannot run, stop at the last reachable rung, record that limit, and do not substitute a passing run elsewhere.

### 4. Choose the disposition

- **Fix at the owner** when the class is product concurrency, lifecycle, or process-global contamination and the reproduction is deterministic: repair the component that allocates, publishes readiness, mutates global state, or owns teardown, and prove the pre-fix state fails while the same topology passes after.
- **Register a known issue** in [docs/KNOWN_ISSUES.md](../../../docs/KNOWN_ISSUES.md) when the failure is a one-off or external, the confirming measurement is still missing, and the re-evaluation trigger can be written narrowly; include the class and mark what is unverified.
- **Write a postmortem** in [docs/postmortem/README.md](../../../docs/postmortem/README.md) when the class is systemic: the mechanism is subtle, the escape was a gap in tests or tooling, and the guardrail deserves a durable record. The postmortem inherits this classification and the reproduction result.
- **Report as external** when runner or provider evidence lives outside this repository; name the missing fact instead of assigning a class.

Do not hide a classified failure behind a retry, a wider timeout, a snapshot refresh, or a weaker assertion.

## Verification

- The classification names its class and cites the frozen evidence: HEAD, run id or command, exit code, and the first signature.
- The smallest topology either reproduces the signature or states the reproduction limit; a rerun alone is not a reproduction.
- A fix carries a negative control: the old state fails and the same topology passes after, or the reason that control is impossible is written down.
- A deferred failure has a KI row with a narrow re-evaluation trigger and an explicit unverified note; a systemic one has a postmortem that passes `npm run check:repo-rules`.
- Run the owning command and, when [docs/KNOWN_ISSUES.md](../../../docs/KNOWN_ISSUES.md) or [docs/postmortem/](../../../docs/postmortem/README.md) changed, run `npm run check:repo-rules`.

## Anti-patterns

- Rerunning until green and calling the result stable.
- Assigning "infra" or "flaky" from one failed run without runner evidence.
- Collapsing timeout, signal, exit code, and assertion into a single inferred cause.
- Adding retries, sleeps, or a larger timeout before classifying the failure.
- Reproducing under artificial load or with a different config than the failing run.
- Writing a postmortem for a one-off typo, or filing a known issue with no measurable trigger.
