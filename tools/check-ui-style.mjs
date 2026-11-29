#!/usr/bin/env node
/**
 * dsh-cowork UI style guard.
 *
 * Turns the rules owned by `docs/design/ui-replication/style-guard.md` and
 * `token-mapping.md` into a check that runs inside `npm run check`. It reads the
 * CSS template literals in `src/client/**` as text (no browser, no renderer), so
 * a violation is reported at `file:line` with a rule id, the offending
 * declaration, and the fix.
 *
 * The rules this guard owns, with the plan ids they implement
 * (`docs/design/ui-replication/style-guard.md` §3):
 *
 * | id              | plan id | rejects                                                       |
 * |-----------------|---------|---------------------------------------------------------------|
 * | `raw-color`     | C1, C2  | a literal hex/`rgb()`/`hsl()`/`white`/`black` in a value position |
 * | `radius`        | C4      | a `border-radius` value that is not a token reference           |
 * | `font-weight`   | C3      | a `font-weight` above 500, including `650`/`750` and `bold`     |
 * | `important`     | C5      | `!important` in any declaration                                |
 * | `dsw-token`     | C6      | a declaration that defines a host-namespace `--dsw-*` name      |
 * | `bare-hover`    | —       | a `:hover` rule with no `:focus-visible`/`:focus-within` counterpart |
 * | `reduced-motion`| —       | a module with motion and no `prefers-reduced-motion: reduce` block |
 * | `focus-visible` | —       | an interactive component under `src/client/ui` with no ring hook |
 *
 * C7 (a neutral border and a box-shadow in one rule block) and C8 (a full-round
 * radius without a paired `corner-shape`) stay deferred in the plan doc: C7 needs
 * the elevation token T2, C8 needs the host's `corner-shape` support verified.
 *
 * Existing violations are frozen in `tools/ui-style-baseline.json` with a
 * reason, an owner, and a retirement trigger, per file+rule total and per
 * selector inside that total. The baseline is a ratchet, not a waiver: a new
 * violation is red at its own line, and a count that no longer matches the tree
 * is red too, because shrinking the tree means lowering the number in the same
 * commit instead of leaving a silent allowance behind.
 *
 * Scope notes that the report prints rather than hides: only style modules are
 * checked (inline `style={{}}` in TSX and non-client sources are not), and the
 * `focus-visible` rule covers `src/client/ui`, the component layer that M1/M2
 * creates — the count of files it actually read is printed either way.
 *
 * Usage:
 *   node tools/check-ui-style.mjs                  report and exit 1 on a problem
 *   node tools/check-ui-style.mjs --print-baseline print the ratchet data for the current tree
 *
 * A change that removes frozen violations must lower the baseline in the same
 * commit. `--print-baseline` rewrites the data for the current tree and keeps the
 * reviewed reason/owner/retireWhen of every file+rule that still has violations,
 * so a migration refreshes it with one command and reviews the shrunk diff.
 */

import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** Root of the style modules this guard reads. */
export const STYLE_ROOT = 'src/client'

/** Root of the shared component layer; the focus-visible rule reads it. */
export const COMPONENT_ROOT = 'src/client/ui'

/** Data file that freezes reviewed existing violations. */
export const BASELINE_PATH = 'tools/ui-style-baseline.json'

/**
 * A token source owns raw colour values by definition, so `raw-color` skips it.
 * The rule is the file name, not a placeholder path: naming a module
 * `tokens.*` or `theme.*` is a deliberate act of declaring it the token home,
 * and only `raw-color` is skipped there — radius, hover, motion and focus rules
 * still apply.
 */
const TOKEN_FILE = /(?:^|\/)(?:tokens|theme)\.(?:ts|tsx|css)$/

/** Rule ids with their fix text; the fix is printed so a failure is actionable. */
export const RULES = Object.freeze({
  'raw-color': 'use a host token (var(--dsw-alias-..., <design fallback>)); register a token gap when none exists (token-mapping.md §5)',
  radius: 'use a host radius step (--dsw-radius-*); register an unverified step as T3 instead of writing a new literal',
  'bare-hover': 'pair the selector with :focus-visible (or the container with :focus-within); hover is only an enhancement (components.md states)',
  'reduced-motion': 'add a @media (prefers-reduced-motion: reduce) block that drops transition/animation to none',
  'focus-visible': 'a focusable component must render the focus-visible ring (components.md states)',
  'font-weight': 'keep weight at 500 or below; emphasis comes from colour and size, not weight (token-mapping.md §4)',
  important: 'raise selector specificity instead of !important; the plan baseline is zero',
  'dsw-token': 'define only --cw-*/--cwi-*/--cwk-* thin aliases; --dsw-* is the host namespace (token-mapping.md §1)',
})

const RULE_IDS = Object.keys(RULES)

/** A style module assigns a `*_CSS` constant; the value may be a literal or a concatenation. */
const STYLE_ASSIGNMENT = /[A-Za-z_]*CSS\s*=/

/**
 * Whether a source is a style module: a `.ts` file that assigns a `*_CSS`
 * constant and holds a template literal.
 *
 * The assignment is allowed to be a concatenation (`WORK_ITEM_CSS = CWK_CSS + \`…\``)
 * because the panel and the work-item sheets already prefix the shared component
 * sheet; requiring `= \`` would silently stop checking half the tree. A token
 * file that builds its CSS from an array is not matched, and that is fine — a
 * token file is only exempt from `raw-color`, so nothing else would be found in it.
 *
 * @param {string} rel Repo-relative POSIX path.
 * @param {string} text Module source.
 */
export function isStyleModule(rel, text) {
  return rel.endsWith('.ts') && STYLE_ASSIGNMENT.test(text) && text.includes('`')
}

/** Declarations that produce motion and therefore need a reduced-motion branch. */
const MOTION_VALUE = /^(?:(?:0|0s|0ms|none)(?:\s|$)|$)/

/** Signals that a component can receive keyboard focus. */
const INTERACTIVE_MARKER = /(?:<button\b|<input\b|<select\b|<textarea\b|<a\s|onClick=|onKeyDown=|role="button"|tabIndex=)/

/** A real focus pseudo-class at the end of a selector; prose about focus does not match. */
const FOCUS_PSEUDO = /:(?:focus-visible|focus-within)$/

/** A hardcoded class name a component emits: `className="a b"`, `className={`a`}`, `className={'a'}`. */
const HARDCODED_CLASS = /className=(?:"([^"]*)"|\{`([^`]*)`\}|\{'([^']*)'\})/g

/** A component that declares a `className` prop leaves the ring to the owning stylesheet. */
const FORWARDED_CLASS = /\bclassName\??\s*:/

/** Files under `dir` whose name ends with `extension`, as repo-relative POSIX paths. */
function walkFiles(root, dir, extension) {
  const abs = resolve(root, dir)
  if (!existsSync(abs)) return []
  const found = []
  const visit = (relDir) => {
    for (const entry of readdirSync(resolve(root, relDir), { withFileTypes: true })) {
      const rel = `${relDir}/${entry.name}`
      if (entry.isDirectory()) visit(rel)
      else if (entry.isFile() && entry.name.endsWith(extension)) found.push(rel)
    }
  }
  visit(dir)
  return found.sort()
}

/** 1-based line of `offset` inside `text`. */
function lineOf(text, offset) {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i += 1) if (text[i] === '\n') line += 1
  return line
}

/** Every template literal in `text` with the offset of its body. */
function templateSpans(text) {
  const spans = []
  const pattern = /`([\s\S]*?)`/g
  for (const match of text.matchAll(pattern)) spans.push({ body: match[1], bodyStart: match.index + 1 })
  return spans
}

/**
 * Blank out CSS comments while keeping every offset, so a `/* ... *\/` note never
 * becomes part of a selector or a declaration.
 */
function stripCssComments(body) {
  return body.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '))
}

/**
 * Split a CSS body into rule blocks with their declaration bodies.
 *
 * At-rules stay in `selectorPath` so `@media`/`@supports` wrappers do not
 * collapse into a selector, and `@keyframes` steps (`from`/`to`/`0%`) read as
 * ordinary blocks whose declarations are still checked for colour and radius.
 *
 * @param {string} body Comment-stripped CSS.
 * @returns {Array<{selectorPath: string[], selectorStart: number, decls: Array<{text: string, start: number}>}>}
 */
function parseBlocks(body) {
  const blocks = []
  const stack = []
  let i = 0
  let segStart = 0
  let declStart = 0
  const pushDecl = (start, end) => {
    const raw = body.slice(start, end).trim()
    if (raw !== '') stack.at(-1)?.decls.push({ text: raw, start })
  }
  while (i < body.length) {
    const ch = body[i]
    if (ch === '{') {
      const selector = body.slice(segStart, i).trim()
      stack.push({ selector, selectorStart: segStart, decls: [] })
      segStart = i + 1
      declStart = i + 1
    } else if (ch === '}') {
      pushDecl(declStart, i)
      const block = stack.pop()
      if (block && !block.selector.startsWith('@')) {
        const selectorPath = stack.map((entry) => entry.selector)
        blocks.push({ selector: block.selector, selectorPath, selectorStart: block.selectorStart, decls: block.decls })
      }
      segStart = i + 1
      declStart = i + 1
    } else if (ch === ';') {
      pushDecl(declStart, i)
      declStart = i + 1
    }
    i += 1
  }
  return blocks
}

/** Replace every `var(...)` — including nested fallbacks — with a marker. */
function stripVarFallbacks(value) {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    if (!value.startsWith('var(', i)) {
      out += value[i]
      continue
    }
    let depth = 0
    let j = i + 3
    for (; j < value.length; j += 1) {
      if (value[j] === '(') depth += 1
      else if (value[j] === ')') {
        depth -= 1
        if (depth === 0) break
      }
    }
    out += 'VAR'
    i = j
  }
  return out
}

/** `prop: value` split at the first colon; null when the declaration has none. */
function splitDeclaration(text) {
  const colon = text.indexOf(':')
  if (colon < 0) return null
  return { prop: text.slice(0, colon).trim().toLowerCase(), value: text.slice(colon + 1).trim() }
}

const HEX = /#[0-9a-fA-F]{3,8}\b/g
const COLOR_FUNCTION = /\b(?:rgba?|hsla?)\s*\(/g
const NAMED_COLOR = /\b(?:white|black)\b/g
const NONZERO_NUMBER = /\d*[1-9]/

/** Literal colour values in one declaration value, after fallbacks are removed. */
function colorLiterals(value) {
  const bare = stripVarFallbacks(value)
  return [...bare.matchAll(HEX), ...bare.matchAll(COLOR_FUNCTION), ...bare.matchAll(NAMED_COLOR)].map(
    (match) => match[0],
  )
}

/** A selector list split into its individual selectors. */
function selectorsOf(selector) {
  return selector
    .split(',')
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

/** A selector with its focus/hover/active pseudo-classes removed. */
function stateSignature(selector) {
  return selector.replace(/:(?:hover|focus-visible|focus-within|focus|active)\b/g, '').replace(/\s+/g, ' ').trim()
}

/**
 * A shared focus ring is a rule that can land on any descendant, e.g.
 * `.cw-root :focus-visible { ... }` or `.cwi-panel :focus-within { ... }`. It
 * covers a hover rule in the same module because every focusable descendant
 * already gets the ring; files that instead style each control must pair each
 * hover explicitly.
 */
function hasSharedFocusRing(selectors) {
  return selectors.some((selector) => /^(?:[^+~]*\s)?\*?:(?:focus-visible|focus-within)$/.test(selector))
}

/**
 * A font weight above 500. Non-hundred values (`650`, `750`) and the `bold`
 * keyword count; `normal`, `lighter`, `inherit` and `var()` do not, because the
 * check cannot know a token's resolved weight.
 */
function isHeavyWeight(value) {
  const first = value.trim().split(/\s+/)[0]
  if (first === 'bold' || first === 'bolder') return true
  return /^[0-9]{1,4}$/.test(first) && Number(first) > 500
}

/** Whether a declaration value asks for motion. */
function isMotion(prop, value) {
  if (prop !== 'transition' && prop !== 'animation') return false
  return !MOTION_VALUE.test(value.trim())
}

/**
 * Violations in one style module.
 *
 * @param {string} file Repo-relative POSIX path.
 * @param {string} text Module source.
 * @returns {Array<{file: string, line: number, rule: string, selector: string, declaration: string}>}
 */
export function moduleViolations(file, text) {
  const violations = []
  const tokenFile = TOKEN_FILE.test(file)
  const blocks = []
  for (const span of templateSpans(text)) {
    const body = stripCssComments(span.body)
    for (const block of parseBlocks(body)) blocks.push({ ...block, base: span.bodyStart })
  }
  const selectors = blocks.flatMap((block) => selectorsOf(block.selector))
  const sharedRing = hasSharedFocusRing(selectors)
  const focusSignatures = new Set(
    selectors.filter((selector) => /:focus-(?:visible|within)\b/.test(selector)).map(stateSignature),
  )
  const reportedHover = new Set()
  let firstMotion = null

  for (const block of blocks) {
    const selector = block.selectorPath.concat(block.selector).join(' ').replace(/\s+/g, ' ').trim()
    const own = selectorsOf(block.selector.replace(/\s+/g, ' '))
    const line = lineOf(text, block.base + block.selectorStart)
    for (const decl of block.decls) {
      const parsed = splitDeclaration(decl.text)
      if (!parsed) continue
      const { prop, value } = parsed
      const declLine = lineOf(text, block.base + decl.start)
      if (!tokenFile) {
        const literals = colorLiterals(value)
        if (literals.length > 0) {
          violations.push({
            file, line: declLine, rule: 'raw-color', selector, declaration: `${prop}: ${literals[0]}`,
          })
        }
      }
      if (prop === 'border-radius') {
        const bare = stripVarFallbacks(value).trim()
        if (NONZERO_NUMBER.test(bare)) {
          violations.push({ file, line: declLine, rule: 'radius', selector, declaration: `${prop}: ${value}` })
        }
      }
      if (prop === 'font-weight' && isHeavyWeight(value)) {
        violations.push({ file, line: declLine, rule: 'font-weight', selector, declaration: `${prop}: ${value}` })
      }
      if (value.includes('!important')) {
        violations.push({ file, line: declLine, rule: 'important', selector, declaration: `${prop}: ${value}` })
      }
      if (prop.startsWith('--dsw-')) {
        violations.push({ file, line: declLine, rule: 'dsw-token', selector, declaration: `${prop}: ${value}` })
      }
      if (isMotion(prop, value) && firstMotion === null) {
        firstMotion = { line: declLine, selector, declaration: `${prop}: ${value}` }
      }
    }
    if (!sharedRing) {
      for (const one of own) {
        if (!one.includes(':hover')) continue
        const signature = stateSignature(one)
        if (focusSignatures.has(signature) || reportedHover.has(one)) continue
        reportedHover.add(one)
        violations.push({ file, line, rule: 'bare-hover', selector: one, declaration: 'no :focus-visible / :focus-within counterpart' })
      }
    }
  }

  const reducedMotion = blocks.some((block) =>
    block.selectorPath.some((entry) => /@media[^{]*prefers-reduced-motion\s*:\s*reduce/.test(entry)),
  )
  if (firstMotion && !reducedMotion) {
    violations.push({
      file,
      line: firstMotion.line,
      rule: 'reduced-motion',
      selector: firstMotion.selector,
      declaration: firstMotion.declaration,
    })
  }
  return violations
}

/**
 * Hardcoded class names a component emits beside its markup.
 *
 * @param {string} text Component source.
 * @returns {string[]} Class names, in source order.
 */
function hardcodedClasses(text) {
  const names = []
  for (const match of text.matchAll(HARDCODED_CLASS)) {
    const value = match[1] ?? match[2] ?? match[3] ?? ''
    for (const name of value.split(/\s+/)) if (name !== '') names.push(name)
  }
  return names
}

/**
 * Focus selectors a component really styles: a parsed rule block that carries a
 * focus pseudo-class and at least one declaration. A mention in prose or a
 * comment is not a ring.
 *
 * @param {string} text Component source.
 * @returns {string[]} Selector strings, in source order.
 */
function componentOwnRingSelectors(text) {
  const selectors = []
  for (const span of templateSpans(text)) {
    for (const block of parseBlocks(stripCssComments(span.body))) {
      if (block.decls.length === 0) continue
      for (const selector of selectorsOf(block.selector)) {
        if (FOCUS_PSEUDO.test(selector)) selectors.push(selector)
      }
    }
  }
  return selectors
}

/**
 * Whether a stylesheet selector targets one class name as a whole token, so
 * `.cwk-btn` does not match `.cwk-btn-icon`.
 *
 * @param {string} selector Parsed CSS selector.
 * @param {string} name Class name without the dot.
 */
function selectorCoversClass(selector, name) {
  if (!FOCUS_PSEUDO.test(selector) && !selector.includes(':focus-within ')) return false
  return new RegExp(`\\.${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(selector)
}

/**
 * Violations in one component file: an interactive component needs a focus ring
 * hook, because hover is only an enhancement.
 *
 * Three hooks count, in the order the layer actually uses them:
 * 1. the component styles `:focus-visible`/`:focus-within` itself;
 * 2. a class it hardcodes has a focus rule in the component layer's stylesheet;
 * 3. it declares a `className` prop, so the calling stylesheet owns the ring
 *    (a generic wrapper such as a shared button has no class of its own).
 *
 * A textual check cannot follow a class through a call site, so a component that
 * hardcodes unstyled interaction is the failure this rule can prove; a ring that
 * lives in a caller's stylesheet is checked there by the `bare-hover` rule.
 *
 * @param {string} file Repo-relative POSIX path.
 * @param {string} text Component source.
 * @param {string[]} [ringSelectors] Selectors that carry a focus rule in the component layer.
 */
export function componentViolations(file, text, ringSelectors = []) {
  if (!INTERACTIVE_MARKER.test(text)) return []
  if (componentOwnRingSelectors(text).length > 0) return []
  const classes = hardcodedClasses(text)
  if (classes.length === 0 && FORWARDED_CLASS.test(text)) return []
  const ringed = classes.some((name) => ringSelectors.some((selector) => selectorCoversClass(selector, name)))
  if (ringed) return []
  const line = lineOf(text, text.search(INTERACTIVE_MARKER))
  return [{
    file,
    line,
    rule: 'focus-visible',
    selector: classes.length > 0 ? `.${classes.join(' .')}` : '(component)',
    declaration: `focusable element with no focus ring hook (${classes.length > 0 ? 'no class in it has a focus rule' : 'no className prop, no focus styling'})`,
  }]
}

/**
 * Read the tree and produce the guard report.
 *
 * @param {{root: string, styleFiles?: Array<[string, string]>, componentFiles?: Array<[string, string]>}} options
 *   `styleFiles`/`componentFiles` are `[relative path, text]` pairs; omit them to
 *   read the tree (tests pass them in so the guard runs without fixtures on disk).
 * @returns {{violations: Array<object>, modules: string[], tokenFiles: string[], componentFiles: string[], componentRootPresent: boolean}}
 */
export function styleGuardReport({ root, styleFiles, componentFiles } = {}) {
  const sources = styleFiles ?? walkFiles(root, STYLE_ROOT, '.ts')
    .map((rel) => [rel, readFileSync(resolve(root, rel), 'utf8')])
    .filter(([rel, text]) => isStyleModule(rel, text))
  const components = componentFiles ?? walkFiles(root, COMPONENT_ROOT, '.tsx')
    .map((rel) => [rel, readFileSync(resolve(root, rel), 'utf8')])
  const violations = []
  const modules = []
  const tokenFiles = []
  for (const [file, text] of sources) {
    if (TOKEN_FILE.test(file)) tokenFiles.push(file)
    modules.push(file)
    violations.push(...moduleViolations(file, text))
  }
  const ringSelectors = []
  for (const [file, text] of sources) {
    if (!file.startsWith(`${COMPONENT_ROOT}/`)) continue
    for (const span of templateSpans(text)) {
      for (const block of parseBlocks(stripCssComments(span.body))) {
        for (const selector of selectorsOf(block.selector)) {
          if (FOCUS_PSEUDO.test(selector)) ringSelectors.push(selector)
        }
      }
    }
  }
  const componentPaths = []
  for (const [file, text] of components) {
    componentPaths.push(file)
    violations.push(...componentViolations(file, text, ringSelectors))
  }
  return {
    violations,
    modules: modules.sort(),
    tokenFiles: tokenFiles.sort(),
    componentFiles: componentPaths.sort(),
    componentRootPresent: componentFiles ? true : existsSync(resolve(root, COMPONENT_ROOT)),
  }
}

/** Structural problems in the baseline data itself. */
function baselineShapeProblems(baseline) {
  const problems = []
  if (!baseline || typeof baseline !== 'object' || !Array.isArray(baseline.entries)) {
    return [`${BASELINE_PATH}: must be an object with an entries array`]
  }
  const seen = new Set()
  for (const [index, entry] of baseline.entries.entries()) {
    const label = `${BASELINE_PATH} entries[${index}]`
    if (!entry || typeof entry !== 'object') {
      problems.push(`${label}: must be an object`)
      continue
    }
    if (typeof entry.file !== 'string' || entry.file === '' || entry.file.includes('*')) {
      problems.push(`${label}: file must be one concrete path; wildcards and directories are not an exception`)
    }
    if (!RULE_IDS.includes(entry.rule)) problems.push(`${label}: rule must be one of ${RULE_IDS.join(', ')}`)
    if (!Number.isInteger(entry.count) || entry.count <= 0) problems.push(`${label}: count must be a positive integer`)
    for (const field of ['reason', 'owner', 'retireWhen']) {
      if (typeof entry[field] !== 'string' || entry[field].trim() === '') {
        problems.push(`${label}: ${field} is required; an exception without one is a permanent waiver`)
      }
    }
    if (!entry.selectors || typeof entry.selectors !== 'object' || Array.isArray(entry.selectors)) {
      problems.push(`${label}: selectors must be an object mapping each frozen selector to its count`)
    } else {
      let sum = 0
      for (const [selector, count] of Object.entries(entry.selectors)) {
        if (selector.trim() === '' || selector.includes('*')) {
          problems.push(`${label}: selector "${selector}" must be concrete; wildcards are not an exception`)
        }
        if (!Number.isInteger(count) || count <= 0) problems.push(`${label}: selector "${selector}" needs a positive count`)
        else sum += count
      }
      if (Number.isInteger(entry.count) && sum !== entry.count) {
        problems.push(`${label}: count=${entry.count} does not equal the ${sum} selector counts`)
      }
    }
    const key = `${entry.file}|${entry.rule}`
    if (seen.has(key)) problems.push(`${label}: repeats ${key}`)
    seen.add(key)
  }
  return problems
}

/**
 * Compare the tree against the baseline.
 *
 * The baseline freezes per `file+rule` totals and, inside that, per-selector
 * counts. The selector map is what keeps a new violation pointed at its own
 * line: inserting a colour into a rule that never had one is red at that line,
 * not at some already-frozen neighbour. The totals make a removal a red too, so
 * shrinking the tree lowers the number in the same commit.
 *
 * @param {{entries: Array<object>}} baseline Frozen existing violations.
 * @param {Array<object>} violations Current violations.
 * @returns {string[]} Problems; each names the file, line, rule, declaration, and fix.
 */
export function baselineProblems(baseline, violations) {
  const problems = baselineShapeProblems(baseline)
  if (problems.length > 0) return problems
  const tolerated = new Map(baseline.entries.map((entry) => [`${entry.file}|${entry.rule}`, entry]))
  const frozen = new Map()
  for (const violation of violations) {
    const key = `${violation.file}|${violation.rule}`
    if (!frozen.has(key)) frozen.set(key, new Map())
    const bySelector = frozen.get(key)
    if (!bySelector.has(violation.selector)) bySelector.set(violation.selector, [])
    bySelector.get(violation.selector).push(violation)
  }

  for (const entry of baseline.entries) {
    const key = `${entry.file}|${entry.rule}`
    const actualSelectors = frozen.get(key)
    if (!actualSelectors) {
      problems.push(
        `${entry.file} · ${entry.rule} — baseline count=${entry.count} matches nothing (file renamed or violations gone); delete the entry`,
      )
      continue
    }
    let total = 0
    for (const [selector, items] of actualSelectors) {
      total += items.length
      const allowed = entry.selectors[selector] ?? 0
      for (const item of items.slice(allowed)) {
        const context = allowed === 0
          ? 'new violation; the baseline is not a waiver'
          : `${items.length} violation(s) for this selector, baseline freezes ${allowed}`
        problems.push(
          `${item.file}:${item.line} · ${item.rule} · ${item.selector} · ${item.declaration} — ${context}. Fix: ${RULES[item.rule]}`,
        )
      }
    }
    for (const selector of Object.keys(entry.selectors)) {
      if (actualSelectors.has(selector)) continue
      problems.push(
        `${entry.file} · ${entry.rule} · "${selector}" — baseline selector matches nothing (renamed or removed); drop it from selectors`,
      )
    }
    if (total < entry.count) {
      problems.push(
        `${entry.file} · ${entry.rule} — baseline count=${entry.count} but the tree holds ${total}; lower the count in the same commit`,
      )
    }
  }

  for (const [key, bySelector] of frozen) {
    if (tolerated.has(key)) continue
    for (const items of bySelector.values()) {
      const item = items[0]
      problems.push(
        `${item.file}:${item.line} · ${item.rule} · ${item.selector} · ${item.declaration} — new violation; the baseline is not a waiver. Fix: ${RULES[item.rule]}`,
      )
    }
  }
  return problems
}

/** Read and parse the baseline; a missing or unparsable file is a problem, not a pass. */
export function readBaseline(root) {
  const target = resolve(root, BASELINE_PATH)
  if (!existsSync(target)) return { baseline: null, error: `${BASELINE_PATH}: missing; the guard needs reviewed existing violations` }
  try {
    return { baseline: JSON.parse(readFileSync(target, 'utf8')), error: null }
  } catch (error) {
    return { baseline: null, error: `${BASELINE_PATH}: ${error.message}` }
  }
}

/**
 * The guard entry point used by `npm run check`.
 *
 * @param {string} root Repository root.
 * @returns {{problems: string[], report: object, baseline: object|null}}
 */
export function styleGuardProblems(root) {
  const report = styleGuardReport({ root })
  const { baseline, error } = readBaseline(root)
  if (error) return { problems: [error], report, baseline: null }
  return { problems: baselineProblems(baseline, report.violations), report, baseline }
}

/** Human-readable scope line: what was read, and what deliberately was not. */
export function describeScope(report) {
  const components = report.componentRootPresent
    ? `${report.componentFiles.length} component files under ${COMPONENT_ROOT}`
    : `0 component files (${COMPONENT_ROOT} does not exist yet; the focus-visible rule covers it once it does)`
  return `${report.modules.length} style modules · ${components} · not checked: TSX inline style={{}} and sources outside src/client`
}

/** Baseline data for the current tree, keeping reviewed reasons where they exist. */
function printBaseline(root) {
  const report = styleGuardReport({ root })
  const { baseline } = readBaseline(root)
  const known = new Map((baseline?.entries ?? []).map((entry) => [`${entry.file}|${entry.rule}`, entry]))
  const grouped = new Map()
  for (const violation of report.violations) {
    const key = `${violation.file}|${violation.rule}`
    if (!grouped.has(key)) grouped.set(key, [])
    grouped.get(key).push(violation)
  }
  const entries = [...grouped.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, items]) => {
      const selectors = {}
      for (const item of items) selectors[item.selector] = (selectors[item.selector] ?? 0) + 1
      return {
        file: items[0].file,
        rule: items[0].rule,
        count: items.length,
        selectors,
        samples: items.slice(0, 3).map((item) => `L${item.line} ${item.selector} · ${item.declaration}`),
        reason: known.get(key)?.reason ?? '',
        owner: known.get(key)?.owner ?? '',
        retireWhen: known.get(key)?.retireWhen ?? '',
      }
    })
  // Keep the reviewed top-level prose (`why`) while replacing the frozen data.
  const header = { ...baseline }
  delete header.entries
  console.log(JSON.stringify({ ...header, version: 1, entries }, null, 2))
}

/**
 * Run as a program only when this file is the entry point. Both sides are
 * realpath'd because macOS reports `/var/...` for a temp dir while the module
 * URL carries the resolved `/private/var/...`.
 */
function isEntryPoint() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

const invokedDirectly = isEntryPoint()

if (invokedDirectly) {
  const root = resolve(here, '..')
  if (process.argv.includes('--print-baseline')) {
    printBaseline(root)
    process.exit(0)
  }
  const { problems, report, baseline } = styleGuardProblems(root)
  console.log(`ui-style-guard: ${describeScope(report)}`)
  console.log(`ui-style-guard: baseline ${baseline?.entries?.length ?? 0} entries freeze ${report.violations.length} existing violations`)
  for (const problem of problems) console.log(`  ${problem}`)
  if (problems.length > 0) {
    console.error(`ui-style-guard: ${problems.length} problem(s)`)
    process.exit(1)
  }
  console.log('ui-style-guard: ok')
}
