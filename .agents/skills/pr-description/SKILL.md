---
name: pr-description
description: Use when creating or updating a dsh-cowork pull request description, including motivation, behavior changes, test design, actual test entries, and reviewable evidence
---

# PR description

Write the PR as evidence for a reviewer who has not followed the session. State only behavior the diff guarantees and tests cover; never present a plan or a self-report as a completed result.

## When to use

Use when opening a PR, moving a draft to ready, or updating a description after a behavior change, review round, or base update. This skill owns both the PR structure and the description content; there is no separate `.github/pull_request_template.md` file.

## How

### PR structure

Use this exact skeleton in this order. Do not replace the headings with a prose narrative.

```markdown
## Motivation

<!-- One sentence: what problem does this PR solve? Use Fixes/Closes/Resolves #N, or Refs #N for context. -->

## Changes

### Interface changes

<!-- Commands, scripts, config keys, exports, bundle/preset or persisted formats. Write None when there are none. -->

### Behavior changes

<!-- User-, model-, developer-, or system-visible behavior. State only what the diff and tests guarantee. Write None when there are none. -->

### Invariant impact

<!-- Affected invariant ids and journeys from tests/acceptance/invariants.json, the lanes their reach requires, and the negative controls. When none move, say that the change does not alter a product promise and why. -->

### Review focus

<!-- Name the riskiest seam or decision a reviewer should inspect first. -->

## Testing

### Test design

<!-- Use the change-type table below. Items that Changes lists as None need no test design. -->

### Test entries

<!-- One line per test actually run: command, behavior covered, result. -->

### Not run

<!-- Name every relevant check that did not run, with the reason. Write None when all required checks ran. -->

## Evidence

<!-- Reviewable proof only: counts, artifact identity, file hashes, screenshots, or external state. -->

## AI usage

<!-- Which steps AI performed, which steps the human performed (decisions, revisions, reviews), and which conclusions no one verified. Do not include percentages, scores, or grades, and do not add a badge. -->
```

1. **Fill the title and Motivation.** State the problem in one sentence and reference the same-repository issue with `Fixes/Closes/Resolves #N` or `Refs #N`. A PR number is not an issue reference.
2. **Changes.** Separate interface changes (commands, scripts, config keys, exports, bundle/preset or persisted formats) from observable behavior changes (defaults, output, timing, errors, model-visible text). Write `None` where there are none. `### Invariant impact` names the affected invariant ids and journeys (or states that no product promise moves and why) and the lanes their `reach` requires. Add a short review focus naming the riskiest seam.
3. **Testing.** Start with the test design chosen by change type:

   | Change type | What the test design shows |
   |---|---|
   | Behavior change | A matrix of scenario × behavior before × behavior after × owning test, naming the scenarios that failed or differed before the change |
   | Performance change | Before and after values per stage or scenario, with the measurement conditions: machine, run count, and how the value is taken |
   | Refactor or migration with no behavior change | How unchanged behavior is shown: byte-for-byte comparison, unchanged snapshots, or old-versus-new comparison tests |
   | Documentation only | How the content is checked: links, content examples, or the owning documentation check |
   | Mixed change types | One form for each type present; items that Changes lists as None need no test design |

   Then list only tests actually run, with command and result; state every relevant check that did not run. A release claim includes the `npm run release:verify` result and the blocking rows it reports; never imply a gate passed from a different head. **A rendered `src/client/**` range owes UI evidence:** the `npm run test:browser` entry (command, exit code, scenario count) plus the affected runtime states selected by [review.md](../client-ui-review/references/review.md). A local copy change does not owe a fixed screenshot matrix; a shared control or layout change does owe its affected consumers and states. A missing required check or uninspected scene is a finding, not a note.
4. **Evidence.** Run `npm run dev:change-scope -- --base <verified-base>` for the scope groups and `npm run dev:gate-artifact -- --base <verified-base>` for HEAD, binary diff SHA-256, porcelain, and the same groups. Put that identity in the `## Evidence` section when the base or head changed, with test counts, hashes, screenshots, or external state. Link durable UI evidence as tracked repository paths only when it is intentionally retained; temporary captures stay in the local review directory. State which required scenes were not checked and why. [dispatcher-sessions AgentTeam evidence](../dispatcher-sessions/references/agent-team.md#evidence-and-review) owns identity reuse and scope reconciliation. Long output belongs in a collapsible block or an uploaded artifact, not as a wall of text.
5. **Write the AI usage section.** State plainly which steps AI performed, which steps the human performed (decisions, revisions, reviews), and which conclusions no one verified. Do not include percentages, scores, grades, or badges. Update it when the work or review state changes; do not backfill open PRs that predate this section.
6. **Update instead of appending.** When the PR changes, rewrite affected sections so they describe the current diff and current evidence; do not keep a chronological “round 1, round 2” history. Preserve media or text authored by a human.

### Change-specific disclosures

Write each disclosure in the section it concerns, usually Changes, after a bold English label that names it; do not add headings.

| Change | What the description states | Rule owner |
|---|---|---|
| Changing the behavior an existing test describes | Why the behavior changed | The "Tests describe behavior" rule in [tests/AGENTS.md](../../../tests/AGENTS.md) |
| Raising a budget or threshold | The old and new values, and why the extra room is necessary | [docs/AGENTS.md](../../../docs/AGENTS.md#budgets) budgets |
| Changing `src/client/**` visible behavior | The `test:browser` evidence and every scene not checked | [review.md](../client-ui-review/references/review.md) |

## Verification

- Read the description back and confirm the five headings exist (`## Motivation`, `## Changes`, `## Testing`, `## Evidence`, `## AI usage`) and every Changes item has a Testing or Evidence counterpart.
- Run the listed commands or confirm their recorded results; mark an unrun command in `Not run` rather than implying it passed.
- For a UI change, confirm the `test:browser` entry and the required runtime checks from [review.md](../client-ui-review/references/review.md) are present and reviewed; for a packaging change, include the owning lane's evidence.
- For a `src/client/**` change, confirm the description does not present frozen plan interface paragraphs as the current requirement or acceptance source.
- Confirm `### Invariant impact` names the affected invariants/journeys or states that no product promise moves, and that a release claim reports the current `release:verify` result.
- Confirm `## AI usage` names which steps AI performed, which steps the human performed, and which conclusions no one verified, with no percentages, scores, grades, or badges.
- Confirm the description does not contain secrets, tokens, machine-specific absolute paths, or unverified claims.

## Anti-patterns

- “This PR improves X” without a behavior, test, or evidence entry.
- Listing tests that were not run or implying local results are CI results.
- Opening a rendered `src/client/**` PR ready-for-review with no `test:browser` entry, or claiming visual coverage without checking the affected runtime states in [review.md](../client-ui-review/references/review.md).
- Omitting `### Invariant impact`, or claiming a release without the current `release:verify` result.
- Turning the description into a diff walkthrough or a review-session transcript.
- Updating only the “latest changes” append and leaving earlier sections stale.
- Replacing a required heading with free-form prose, or creating a separate template file that duplicates this structure.
- Putting percentages, scores, grades, or badges in `## AI usage`, or omitting the conclusions that no one verified.
