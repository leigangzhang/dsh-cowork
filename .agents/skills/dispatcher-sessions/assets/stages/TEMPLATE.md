# Stage task template

Copy this template into the run's task file. Keep filled tasks in the run records. The example uses placeholders.

## Fields

### 目标

State the observable deliverable and stopping point in one sentence, such as a merged PR, a marker or a verified installation.

### 输入

- Absolute project root containing `.git` for the execution session's cwd, branch, base SHA and prior PR or run.
- For managed Tasks include Plan, Task, assignment, lease generation, target branch and verified base. List authorized [Task commands](../dispatcher.md#managed-tasks).
- Worktree path if used. The executor changes directory there from the project root.
- Required files and exact sections or line ranges. Avoid broad reading requests or whole layers.
- For upstream code merged in earlier stages, give the digest path. The dispatcher runs `node .agents/skills/dispatcher-sessions/scripts/api-digest.mjs` at the base commit. Read the digest before implementation ranges.
- Copy the previous stage's next-stage input verbatim.
- Known constraints such as missing host or credentials, machine locks and steps needing the owner.
- Copy the seven [reading rules](#reading-rules) verbatim at the end of this field.

### 预先授权的动作

List each allowed action and scope from the owner's current authorization. The template grants nothing. Each approval covers one action, excluding retries, wider scope and merge.

- Include only approved actions such as editing the worktree, `git add`, `git commit`, `git push`, `gh pr create`, `gh pr edit`, `gh pr checks`, `gh pr view` and the listed checks.
- Include installation from `.agents/skills/dispatcher-sessions/assets/profiles/` only with explicit approval, in the second step of the required order. Name the target profile.
- Exclude merging, changing main, force pushes, repository variables, switches, workflows, other local configuration, software installation, `.env` changes and writes outside the repository.
- Stop and ask the dispatcher about any other action. The dispatcher handles only decisions within its authority and refers others to the owner. For host prompts, narrow the command first. The dispatcher decides whether the owner needs to respond and never answers on their behalf.

### 完成检查

Write each check as command → expected result or a fact verifiable by a read-only command. Use existing commands such as `npm run check:repo-rules`, `npm run gates -- pr --base <verified-base>`, `node scripts/dev/heavy-lock.mjs -- <command>` and `npm run dev:review-marker -- --base <verified-base> --verdict <pass|needs_revision|reject> --model <model>`. Check gate ids and workflows against `tools/gates/graph.mjs` and `.github/workflows/`. Label planned checks as pending.

Keep cyclomatic complexity at most 10 per function. Use table-driven tests and separate parsing, validation and execution.

After each function or test, run `npm run dev:preflight -- --complexity`. Before pushing, run `npm run dev:preflight`.

- Give local checks, PR status, CI `pr-gate` and the independent review marker separate entries.
- Name each unrun check and its reason. Only completed checks can pass.
- List owner decisions separately.

### 报告格式

Write stage reports in Chinese using the [report format](../../references/dispatch.md#dispatch-log-and-report). Add stage evidence without changing field order. Save the report in `.dsh-cowork/orchestration/<run>/reports/<stage>.md` outside version control. Reply only with stage, status, PR, head and path. Keep handoffs, result files and decision proposals out of commits.

## Reading rules

Copy these seven rules verbatim into the task input. In V0.7 L8 and L10, whole-file reads used 260k–300k context before the first edit. Tool results averaged 5.5–6.9K characters, about three times L3–L5.

1. Read the digest and specified ranges first. Use signatures from the digest directly. Skip reopening source files just to confirm them.
2. For digests over 20,000 characters, use `rg -n '<symbol or keyword>' <digest-path>` and read the cited ranges.
3. Read one range of one file per command. Locate it with `rg -n` and use `sed -n '<a>,<b>p' <path>`. Limit output to about 200 lines. Avoid chained reads and whole files over 200 lines.
4. Filter long test, build, `gh` and JSON results with `tail -n 40`, `rg <pattern>` or `node -e` for selected fields.
5. Keep interface notes, pitfalls and decisions in `/tmp/<stage-id>-notes.md`. Consult those notes before rereading source.
6. At 250k context before coding, stop exploring and work from known facts. Report missing information under unverified items and risks.
7. Run affected specs or scenarios only. Run the full suite once before pushing. Use focused unit coverage during development and full coverage once at closeout. Read test, build and fallow summaries first and inspect excerpts on failure.

## Review brief

For a review subagent, supply these inputs without the full diff.

- `git diff <base>..<head> --stat` and file ranges for close reading.
- Interface digest and stage report paths.
- Owning Plan section.
- Search only those summaries and files with `rg`. Follow the same reading rules.
- Target peak review context of about 200k or less.

## Required order

When a stage includes repository and external changes, follow this order.

1. **Repository and PR first.** Branch, implement, test, check locally, push, open a PR, obtain independent review, fix findings and confirm head.
2. **External writes second.** Install profiles, change local DSH configuration, repository variables or switches, or external services.

Use the reviewed baseline for external changes. A reversal requires a reason in the task and separate owner authorization. Until automated checks exist, the reviewer verifies order.

## Example with placeholders

```markdown
## 目标

Change <subsystem> from <behavior A> to <behavior B>, open a PR and pass independent review.

## 输入

- Worktree <absolute path>, branch <agent/v05-kx-slug>, base <sha> from <verified-base>.
- Read <document> section <section> and <source> lines <a–b>.
- Digest <root>/.dsh-cowork/orchestration/<run>/digests/<stage-id>.md from node .agents/skills/dispatcher-sessions/scripts/api-digest.mjs at base.
- Previous stage input <verbatim text>.
- Machine lock node scripts/dev/heavy-lock.mjs -- <command> for heavy jobs.
- Reading rules <copy all seven verbatim>.

## 预先授权的动作

- Source <current owner authorization>. Copy only actions explicitly authorized for this run.
- Conditional actions include worktree edits, git add, git commit, git push, gh pr create, gh pr edit, gh pr checks and gh pr view.
- Conditional checks include npm run check:repo-rules, npm run gates -- pr --base <verified-base> and npm run dev:review-marker ...
- Always exclude merging, changing main, force pushes, repository switches, software installation and .env edits. After verification the dispatcher instructs the Plan's dedicated DSH merge session outside 【执行】. A Codex Task executor may merge on explicit instruction.
- External writes <none or authorized profile check and installation after PR using node .agents/skills/dispatcher-sessions/scripts/apply-profile.mjs --check>.

## 完成检查

- npm run check:repo-rules → exit 0.
- npm run gates -- pr --base <verified-base> → exit 0. Explain unrun checks.
- PR <n> is open and pr-gate passed on head <sha>.
- Independent pass marker on head <sha>.

## 报告格式

Write the Chinese report in .dsh-cowork/orchestration/<run>/reports/<stage>.md using the dispatch report format. Reply with stage, status, PR, head and path. Give actual commands and exit codes. Include PR status and unfinished work in the next-stage input.
```
