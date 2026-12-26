# Recall batteries

Search patterns for the taxonomy in [the skill](../SKILL.md#how), calibrated in this repository. Every hit needs semantic judgment: the batteries over-match by design and under-match by nature, so pair them with an unpatterned read of the densest prose in scope.

## Invocation rules

- Run from the repository root with `grep -rnE -I`; this repository does not assume `ripgrep`. `-I` skips binary files.
- Set `BASE=<base>` to the PR base ref or commit for the default scope; `PATH_SET` selects `changed` (default), `full`, or `history`. The `paths` function prints NUL-separated paths and `scan` pipes them through `xargs -0 -r grep`, so filenames with spaces survive, zsh and bash behave the same, and empty input runs no scan. Only `changed` needs `BASE`: `paths` validates it with `git rev-parse --verify --quiet`, and an unknown ref prints `invalid BASE: <ref>` to stderr and returns 2; `full` and `history` ignore `BASE`. Each `scan` runs `paths >/dev/null || return 2` before scanning and stops on a failed validation, so its empty output is not a no-hit result; a bare `paths | xargs ...` pipeline would report `xargs`'s status instead.
- `changed` covers committed changes since `BASE`, then uncommitted (staged and unstaged) changes against `HEAD`, then untracked files. `full` scans a positive path list: root Markdown, `docs/*.md`, `docs/subsystems`, `src`, `scripts`, `tools`, test code, and `.agents/skills`. `history` scans `.agents/notes` on demand; historical sections keep old wording by design, so judge only current-state sections.
- `COMMON_EXCLUDES` is written once and applied to every mode: it drops this skill's own directory (its references quote leaked wording) and archived notes.
- Bound phrases to their context instead of matching bare identifiers: `\bthis PR\b` catches "this PR adds" without matching "this project", and contextual change phrases catch narration without matching legitimate task IDs.
- A zero-hit pattern proves nothing until it matches a known positive, and a noisy pattern proves nothing until it rejects a near-miss negative. Calibrate both before trusting a corpus result.

```sh
BASE=${BASE:-origin/main}
PATH_SET=${PATH_SET:-changed}
COMMON_EXCLUDES='^(\.agents/skills/trim-cot-leakage/|\.agents/notes/archived/)'

paths() {
  case "$PATH_SET" in
    changed)
      if ! git rev-parse --verify --quiet "${BASE}^{commit}" >/dev/null; then
        printf 'invalid BASE: %s\n' "$BASE" >&2
        return 2
      fi
      {
        git diff -z --name-only --diff-filter=ACMR "$BASE" HEAD
        git diff -z --name-only --diff-filter=ACMR HEAD
        git ls-files -z --others --exclude-standard
      } | sort -zu | grep -zvE "$COMMON_EXCLUDES" || true
      ;;
    full)
      git ls-files -z -- \
        ':(glob)*.md' ':(glob)docs/*.md' docs/subsystems \
        src scripts tools \
        ':(glob)tests/**/*.mjs' ':(glob)tests/**/*.ts' ':(glob)tests/**/*.tsx' \
        .agents/skills |
        sort -zu | grep -zvE "$COMMON_EXCLUDES" || true
      ;;
    history)
      git ls-files -z -- .agents/notes |
        sort -zu | grep -zvE "$COMMON_EXCLUDES" || true
      ;;
  esac
}

scan() {
  paths >/dev/null || return 2
  paths | xargs -0 -r grep -rnE -I "$@"
}

# Historical Agent Notes (on demand)
PATH_SET=history
scan '\(decision [0-9]+|\(audit [A-Z][0-9]+|design ledger|\(B ruling|\bused to\b|\bno longer\b|这次改成|本轮改|上一轮评审|原来是.{0,12}现在'
PATH_SET=changed
```

## English battery

```sh
scan '\(decision [0-9]+|\(audit [A-Z][0-9]+|design ledger|\(B ruling|phase [0-9]+'
scan -i '\bthis PR\b|\bthis branch\b|\bthis stack\b|\blater PRs?\b|\bprevious commits?\b|\bthis commit\b'
scan -i '\bused to\b|\bpreviously\b|\bwas renamed\b|\bwas moved\b|this cut|\bcut [0-9]+\b|\bfor now\b'
scan -i '\bno longer\b'
scan -i 'rejected in review|review round|reviewer (confirmed|said|noted|asked|requested)|as of v[0-9]+|it simply|is safe —|is safe --'
scan -i 'probably |should be enough|should suffice'
```

## Chinese battery

```sh
scan '这次改成|这次改|本轮改|本轮把|上一轮评审|上轮评审|评审后.{0,12}(改成|改为|删除|去掉|不再)|评审意见|原来是.{0,12}现在|本版把|本版改|旧版.{0,12}不再|不再使用以前|之前的设计稿'
scan '设计稿|私有|(client|server)[[:space:]]*端'
```

## Known false-positive families

Expect these hits and judge them rather than trimming mechanically:

- **Instrumental "used to"** — "the key used to sign requests" or "used to implement" is instrumental, not temporal; the temporal form has a subject state before it.
- **"No longer" describing runtime behavior** — an invariant, test rationale, or current mechanism can say "no longer" without narrating a repository change.
- **"This PR" in process docs** — documentation about pull requests or review workflow legitimately says "PR"; the ban is on prose adopting one PR's vantage about code.
- **Rejection inside an Alternatives considered slot** — a decision record's genre slot may mention "rejected"; judge whether it records rationale or reviewer choreography.
- **`设计稿` as a named design reference** — code or docs may cite a design artifact that resolves for a current reader; keep resolvable external names and delete the session residue around them.
- **`私有` in ordinary Chinese prose** — describing private structures or implementation details is normal technical Chinese, not an authoring-language slip.
