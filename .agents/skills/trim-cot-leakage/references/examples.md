# Few-shot leakage examples

Calibration examples for [the skill](../SKILL.md). Use them to identify the governing principle, not as text templates. This file deliberately quotes leaked wording; the [recall batteries](recall-batteries.md) exclude this directory.

## Dead citations

**Leaked:** "The registry rejects duplicate names (decision 7: names are flat)."

**Fixed:** "The registry rejects duplicate names; names are flat."

**Leaked:** "Rendering is pure: same snapshot, same string (audit R3)."

**Fixed:** "Rendering is pure: same snapshot, same string."

When a decision has a committed owner, cite its name and path instead of an ordinal; otherwise delete the ordinal and restate the fact beside it.

## Stack and PR vantage

**Leaked:** "A future backend implements this interface (a later PR in this stack)."

**Fixed:** "A backend can implement this interface without changing the render layer."

**Leaked:** "This PR adds cursor-based pagination to the session list."

**Fixed:** "The session list paginates by cursor."

A durable document outlives the PR; state the mechanism as current fact. Pending work belongs in its issue or a `TODO`.

## Change narration and version stamps

**Leaked:** "Colors used to come from `--widget-*` tokens that nothing defined; the alias tokens fixed that (PR #88)."

**Fixed:** "Colors come from the alias tokens; an undefined token renders the fallbacks."

**Leaked:** "This used to double-encode multibyte labels."

**Fixed:** "Without the byte-length guard, multibyte labels double-encode."

**Leaked:** "Batch rendering is synchronous this cut; the async path is roadmap work."

**Fixed:** "Batch rendering is synchronous." The deferral lives in `TODO(widget-batch):` at the call site.

Chinese change narration works the same way:

**Leaked:** "上一轮评审后，本版把旧的标题上限缓存删了，不再使用以前的设计稿方案。"

**Fixed:** "标题上限从当前配置表读取。"

Indexical stamps ("v1", "today", "this cut") go stale when merged. A historical stage name inside a decision record's change-story section is current-state-safe; the indexical form is not.

## Review choreography and reviewer-addressed justification

**Leaked:** "Rejected in review: caching the resolved spec. We keep resolution per-call."

**Fixed (in a decision record's Alternatives considered):** "**Caching the resolved spec.** Rejected: the spec depends on per-call cwd, so a request-keyed cache serves stale roots."

**Leaked:** "The cast is safe — the SDK constructed the object, it simply does not declare the optionals strictly enough."

**Fixed:** "The SDK constructs this object with every optional populated; the declared type is looser than the runtime guarantee."

State the invariant; "it simply…" answers an objection nobody at HEAD raised. If the invariant is visible in code, delete the comment instead.

## Derivation transcripts

**Leaked:** "First we normalize the label, then we truncate it, then we wrap it."

**Fixed:** deleted; the next three lines say the same thing.

**Leaked:** "This test creates a session, sends two messages, waits for the second reply, then asserts four log entries."

**Fixed:** "Two round-trips must produce exactly four log entries — the projection dedupes the shared prefix."

Keep the non-obvious assertion rationale; delete the walkthrough.

## Hedges and planning residue

**Leaked:** "Probably fine to render eagerly for now."

**Fixed:** deleted when a `TODO(widget-batch):` marker already owns the deferral; otherwise write that marker instead of the hedge.

**Leaked:** "A 64 KiB buffer should be enough for most cases."

**Fixed:** "64 KiB holds the largest observed frame (48 KiB) with headroom; a larger frame fails loudly in `decode`."

## Authoring-language slips

**Leaked:** "The renderer runs on the client 端; see the 设计稿 for spacing."

**Fixed:** "The renderer runs on the client side; spacing follows the shared spacing tokens."

**Leaked in a code comment:** `// 更新这里 before returning`

**Fixed:** `// Update this before returning.`

Working-language fragments and session separators are transcription residue; keep names that resolve outside the repository.

## Keeps

- **Issue references** — "The cap applies to the rendered value (issue #1470 owns the follow-up)" resolves at HEAD.
- **Suppression justifications** — `// lint-disable-next-line ... -- reason` is required prose; fix a false reason, never delete it.
- **Measured bounds** — "Depth cap (measured: 512 nests ≈ 0.15s)"; keep "measured" so the number reads as an observation.
- **Runtime old/new** — "The old connection drains before the new one accepts" names live objects during handover.
- **Runtime natural time** — "What is today's date?" asks about the clock, not a repository version.
- **Alternatives considered** — "Rejected: caching the resolved spec" belongs in that genre slot.

## Overcorrection traps

Enumerate a passage's propositions before trimming it.

**Flipping an obligation into an endorsement:**

- Original: "这些直接注册是迁移到 slots 前的例外。"
- Overcorrected: "这些直接注册是被认可的例外。"
- Right: the original. "迁移前" is an obligation; "被认可的" blesses the status quo.

**Promoting a hypothetical to a shipped feature:**

- Original: "A future IPC-based shell subclasses the executor and overrides `spawn`."
- Overcorrected: "An IPC-based shell subclasses the executor and overrides `spawn`."
- Right: "A hypothetical IPC-based shell — none exists — would subclass the executor and override `spawn`."

**Deleting a true fact with the transcript around it:**

- Original: "The gate notice narrates the check order; the notice text is also what `verify-doc-typecheck` compiles against."
- Overcorrected: deleted as narration.
- Right: "The notice text is what `verify-doc-typecheck` compiles against."

**Dropping the measurement source while keeping the number:**

- Original: "The 4 MiB ceiling is measured: the largest generated module is 3.1 MiB."
- Overcorrected: "The ceiling is 4 MiB; the largest generated module is 3.1 MiB."
- Right: the original. Without "measured", the number reads as a definition.
