# Recall batteries

Search patterns for the taxonomy in [the skill](../SKILL.md#how), calibrated in this repository. Every hit needs semantic judgment: the batteries over-match by design and under-match by nature, so pair them with an unpatterned read of the densest prose in scope.

## Invocation rules

- Run from the repository root with `grep -rnE -I`; this repository does not assume `ripgrep`. `-I` skips binary files.
- Exclusions live once in path filters. `COMMON_EXCLUDES` drops this skill's own directory (its references quote leaked wording), archived notes, and dependency/build output. `FULL_EXCLUDES` adds frozen plans, historical Agent Notes, and fixed test data.
- Default `PATHS` is every changed file in this change: staged, unstaged, and untracked. The full-repository assignment is the alternative below; it excludes frozen version plans, historical Agent Notes, and fixed data under `tests/`.
- Scan `.agents/notes/` only on demand with the separate history command; historical sections keep old wording by design, so judge only current-state sections.
- Bound phrases to their context instead of matching bare identifiers: `\bthis PR\b` catches "this PR adds" without matching "this project", and contextual change phrases catch narration without matching legitimate task IDs.
- A zero-hit pattern proves nothing until it matches a known positive, and a noisy pattern proves nothing until it rejects a near-miss negative. Calibrate both before trusting a corpus result.

```sh
COMMON_EXCLUDES='^(\.agents/skills/trim-cot-leakage/|\.agents/notes/archived/|node_modules/|coverage/|lib/)'
FULL_EXCLUDES='^(docs[/]plan[/]|\.agents/notes/|tests/(fixtures|transcripts|visual[/]__screenshots__)[/])'

# Default: changed files in this change
PATHS=$( { git diff --name-only --diff-filter=ACMR HEAD; git ls-files --others --exclude-standard; } | sort -u | grep -vE "$COMMON_EXCLUDES" )

# Full repository
PATHS=$(git ls-files | grep -vE "$COMMON_EXCLUDES|$FULL_EXCLUDES")

# Historical Agent Notes (on demand)
PATHS=$(git ls-files .agents/notes | grep -v '^\.agents/notes/archived/')
grep -rnE -I '\(decision [0-9]+|\(audit [A-Z][0-9]+|design ledger|\(B ruling|\bused to\b|\bno longer\b|这次改成|本轮改|上一轮评审|原来是.{0,12}现在' $PATHS
```

## English battery

```sh
grep -rnE -I '\(decision [0-9]+|\(audit [A-Z][0-9]+|design ledger|\(B ruling|phase [0-9]+' $PATHS
grep -rnE -I -i '\bthis PR\b|\bthis branch\b|\bthis stack\b|\blater PRs?\b|\bprevious commits?\b|\bthis commit\b' $PATHS
grep -rnE -I -i '\bused to\b|\bpreviously\b|\bwas renamed\b|\bwas moved\b|this cut|\bcut [0-9]+\b|\bfor now\b' $PATHS
grep -rnE -I -i '\bno longer\b' $PATHS
grep -rnE -I -i 'rejected in review|review round|reviewer (confirmed|said|noted|asked|requested)|as of v[0-9]+|it simply|is safe —|is safe --' $PATHS
grep -rnE -I -i 'probably |should be enough|should suffice' $PATHS
```

## Chinese battery

```sh
grep -rnE -I '这次改成|这次改|本轮改|本轮把|上一轮评审|上轮评审|评审后.{0,12}(改成|改为|删除|去掉|不再)|评审意见|原来是.{0,12}现在|本版把|本版改|旧版.{0,12}不再|不再使用以前|之前的设计稿' $PATHS
grep -rnE -I '设计稿|私有|(client|server)[[:space:]]*端' $PATHS
```

## Known false-positive families

Expect these hits and judge them rather than trimming mechanically:

- **Instrumental "used to"** — "the key used to sign requests" or "used to implement" is instrumental, not temporal; the temporal form has a subject state before it.
- **"No longer" describing runtime behavior** — an invariant, test rationale, or current mechanism can say "no longer" without narrating a repository change.
- **"This PR" in process docs** — documentation about pull requests or review workflow legitimately says "PR"; the ban is on prose adopting one PR's vantage about code.
- **Rejection inside an Alternatives considered slot** — a decision record's genre slot may mention "rejected"; judge whether it records rationale or reviewer choreography.
- **`设计稿` as a named design reference** — code or docs may cite a design artifact that resolves for a current reader; keep resolvable external names and delete the session residue around them.
- **`私有` in ordinary Chinese prose** — describing private structures or implementation details is normal technical Chinese, not an authoring-language slip.
