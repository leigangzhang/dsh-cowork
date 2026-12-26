# Recall batteries

Search patterns for the taxonomy in [the skill](../SKILL.md#how), calibrated in this repository. Every hit needs semantic judgment: the batteries over-match by design and under-match by nature, so pair them with an unpatterned read of the densest prose in scope.

## Invocation rules

- Use `grep -rnE` from the repository root; this repository does not assume `ripgrep`. Exclude `.git`, `node_modules`, `coverage`, and `lib`, plus `.agents/notes/archived/` with `--exclude-dir=archived` and this skill directory with `--exclude-dir=trim-cot-leakage` (its references quote leaked wording on purpose).
- Use `-i` on natural-language phrases so sentence-initial capitals hit; keep code-like citations case-sensitive.
- Bound complete phrases: `\bthis PR\b` matches "this PR adds" without matching "this project" or "this process".
- A zero-hit pattern proves nothing until it matches a known positive, and a noisy pattern proves nothing until it rejects a near-miss negative. Calibrate both before trusting a corpus result.
- Authoring-language searches target the opposite-language surface: Chinese residue in otherwise-English prose and code comments, and Chinese change narration in Chinese prose. This repository also has Chinese Markdown without a `.zh.md` suffix; judge those hits as Chinese prose rather than residue.

## English battery

```sh
grep -rnE -I --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=coverage --exclude-dir=lib --exclude-dir=archived --exclude-dir=trim-cot-leakage '\(decision [0-9]+|\(audit [A-Z][0-9]+|design §|plan §|design ledger|\(B ruling|\bP-I\b|\bW[0-9]+\b|\bT[0-9]+\b|§[0-9]+' .
grep -rnE -I -i --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=coverage --exclude-dir=lib --exclude-dir=archived --exclude-dir=trim-cot-leakage '\bthis PR\b|\bthis branch\b|\bthis stack\b|\blater PRs?\b|\bprevious commits?\b|\bthis commit\b' .
grep -rnE -I -i --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=coverage --exclude-dir=lib --exclude-dir=archived --exclude-dir=trim-cot-leakage '\bused to\b|\bno longer\b|\bpreviously\b|\bthe old\b|\bwas renamed\b|\bwas moved\b|\bv1\b|this cut|\bcut [0-9]+\b|\btoday\b|\bfor now\b|roadmap' .
grep -rnE -I -i --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=coverage --exclude-dir=lib --exclude-dir=archived --exclude-dir=trim-cot-leakage 'rejected in review|review round|reviewer|as of v[0-9]+|it simply|is safe —|is safe --' .
grep -rnE -I -i --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=coverage --exclude-dir=lib --exclude-dir=archived --exclude-dir=trim-cot-leakage 'probably |should be enough|should suffice' .
```

## Chinese batteries

```sh
grep -rnE -I --include='*.md' --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=coverage --exclude-dir=lib --exclude-dir=archived --exclude-dir=trim-cot-leakage '评审|上一?轮|旧版|老的|不再|以前|本版|遗留' .
grep -rnE -I --include='*.md' --exclude='*.zh.md' --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=coverage --exclude-dir=lib --exclude-dir=archived --exclude-dir=trim-cot-leakage '设计稿|评审|上一?轮|旧版|老的|不再|以前|本版|遗留|私有|(^|[^a-zA-Z])端([^a-zA-Z]|$)' .
grep -rnE -I --include='*.ts' --include='*.tsx' --include='*.js' --include='*.jsx' --include='*.mjs' --include='*.cjs' --include='*.css' --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=coverage --exclude-dir=lib --exclude-dir=archived --exclude-dir=trim-cot-leakage '(//|/\*|\*).*(设计稿|评审|上一?轮|旧版|老的|不再|以前|本版|遗留|私有|端)' .
```

## Known false-positive families

Expect these hits and judge them rather than trimming mechanically:

- **Instrumental "used to"** — "the key used to sign requests" is instrumental, not temporal; the temporal form has a subject state before it.
- **Runtime old/new** — "the old connection drains before the new one accepts" names live objects during handover, not repository history.
- **"This PR" in process docs** — documentation about pull requests or review workflow legitimately says "PR"; the ban is on prose adopting one PR's vantage about code.
- **`v1` as protocol or path segment** — `/v1/...` endpoints and wire-format names are identifiers, not version stamps.
- **`§N` with a committed owner** — external standards and committed documents that own their section numbering stay citable.
- **Plan step and wave IDs** — patterns such as `T2`, `W3`, and `P-I` name real plan, test, or invariant identifiers, not session labels.
- **Runtime "today" and recorded timestamps** — prompts and tests about the current date use natural time; recorded output keeps its voice.
- **本版本 in Chinese prose** — a legitimate rendering of "this release"; the banned stamp is bare 本版.
- **Chinese 不再, 以前, or 评审 in current-state prose** — these often describe current behavior or the review process rather than repository history; judge the vantage of the passage.
- **Alternatives-considered sections** — "rejected" inside a decision record's genre slot is the sanctioned home, not review choreography.
- **Process uses of "reviewer" or "review round"** — documents describing the review workflow name those roles as facts.
- **`端` inside ordinary Chinese compounds** — 客户端 and 服务端 are not authoring-language residue; the bare-端 pattern also hits Chinese prose that the English-residue probe should not judge.
- **Chinese Markdown without a `.zh.md` suffix** — hits in Chinese-authored pages are that prose's normal wording, not residue in an English surface.
