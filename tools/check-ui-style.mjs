#!/usr/bin/env node
/**
 * dsh-cowork UI style guard.
 *
 * Turns the rules owned by `.agents/skills/client-ui-write/references/styling.md` into a check that runs inside
 * `npm run check:repo-rules`. It reads the
 * CSS template literals in `src/client/**` as text (no browser, no renderer), so
 * a violation is reported at `file:line` with a rule id, the offending
 * declaration, and the fix.
 *
 * The rules this guard owns, with the plan id they implement in
 * `.agents/skills/client-ui-write/references/styling.md`:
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
  'raw-color': 'use a runtime semantic token (var(--dsw-alias-..., <design fallback>)); register a token gap when none exists (.agents/skills/client-ui-write/references/styling.md)',
  radius: 'use a runtime radius step (--dsw-radius-*); register an unverified step instead of writing a new literal (.agents/skills/client-ui-write/references/geometry.md)',
  'bare-hover': 'pair the selector with :focus-visible (or the container with :focus-within); hover is only an enhancement (.agents/skills/client-ui-write/references/styling.md)',
  'reduced-motion': 'add a @media (prefers-reduced-motion: reduce) block that drops transition/animation to none',
  'focus-visible': 'a focusable component must render the focus-visible ring (.agents/skills/client-ui-write/references/components.md)',
  'font-weight': 'keep weight at 500 or below; emphasis comes from colour and size, not weight (.agents/skills/client-ui-write/references/styling.md)',
  important: 'raise selector specificity instead of !important; the plan baseline is zero',
  'dsw-token': 'define only --cw-*/--cwi-*/--cwk-* thin aliases; --dsw-* is the runtime namespace (.agents/skills/client-ui-write/references/styling.md)',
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

/** `raw-color` for one declaration; token files own raw colours. */
function colorViolation(file, line, selector, prop, value, tokenFile) {
  if (tokenFile) return null
  const literals = colorLiterals(value)
  return literals.length === 0
    ? null
    : { file, line, rule: 'raw-color', selector, declaration: `${prop}: ${literals[0]}` }
}

/** `radius` for one declaration; only a non-token `border-radius` is a hit. */
function radiusViolation(file, line, selector, prop, value) {
  if (prop !== 'border-radius') return null
  return NONZERO_NUMBER.test(stripVarFallbacks(value).trim())
    ? { file, line, rule: 'radius', selector, declaration: `${prop}: ${value}` }
    : null
}

/** `font-weight` above 500 for one declaration. */
function weightViolation(file, line, selector, prop, value) {
  if (prop !== 'font-weight') return null
  return isHeavyWeight(value)
    ? { file, line, rule: 'font-weight', selector, declaration: `${prop}: ${value}` }
    : null
}

/** `important` for one declaration. */
function importantViolation(file, line, selector, prop, value) {
  return value.includes('!important')
    ? { file, line, rule: 'important', selector, declaration: `${prop}: ${value}` }
    : null
}

/** `dsw-token` for one declaration that defines the host namespace. */
function dswViolation(file, line, selector, prop, value) {
  return prop.startsWith('--dsw-')
    ? { file, line, rule: 'dsw-token', selector, declaration: `${prop}: ${value}` }
    : null
}

/** Every declaration-level rule for one declaration, in rule-id order. */
function declarationViolations(context) {
  const { file, line, selector, prop, value, tokenFile } = context
  return [
    colorViolation(file, line, selector, prop, value, tokenFile),
    radiusViolation(file, line, selector, prop, value),
    weightViolation(file, line, selector, prop, value),
    importantViolation(file, line, selector, prop, value),
    dswViolation(file, line, selector, prop, value),
  ].filter((violation) => violation !== null)
}

/** Remember the first motion declaration of the module. */
function rememberMotion(state, line, selector, parsed) {
  if (state.firstMotion !== null) return
  if (!isMotion(parsed.prop, parsed.value)) return
  state.firstMotion = { line, selector, declaration: `${parsed.prop}: ${parsed.value}` }
}

/** Declaration violations of one block, plus its first motion declaration. */
function scanDeclarations(context) {
  const found = []
  for (const decl of context.block.decls) {
    const parsed = splitDeclaration(decl.text)
    if (parsed === null) continue
    const line = lineOf(context.text, context.block.base + decl.start)
    found.push(...declarationViolations({ ...context, line, prop: parsed.prop, value: parsed.value }))
    rememberMotion(context.state, line, context.selector, parsed)
  }
  return found
}

/** A hover selector needs a focus counterpart unless the module has a shared ring. */
function needsFocusCounterpart(selector, sharedRing, focusSignatures, reportedHover) {
  if (sharedRing) return false
  if (!selector.includes(':hover')) return false
  if (focusSignatures.has(stateSignature(selector))) return false
  return !reportedHover.has(selector)
}

/** Bare hover rules in one block; each selector is reported once per module. */
function hoverViolations(file, line, own, context) {
  const found = []
  for (const selector of own) {
    if (!needsFocusCounterpart(selector, context.sharedRing, context.focusSignatures, context.reportedHover)) continue
    context.reportedHover.add(selector)
    found.push({ file, line, rule: 'bare-hover', selector, declaration: 'no :focus-visible / :focus-within counterpart' })
  }
  return found
}

/** Whether the module carries a reduced-motion branch. */
function hasReducedMotionBlock(blocks) {
  return blocks.some((block) =>
    block.selectorPath.some((entry) => /@media[^{]*prefers-reduced-motion\s*:\s*reduce/.test(entry)),
  )
}

/** The reduced-motion rule, appended after the module's first motion declaration. */
function reducedMotionViolation(file, firstMotion, blocks) {
  if (firstMotion === null) return null
  if (hasReducedMotionBlock(blocks)) return null
  return { file, line: firstMotion.line, rule: 'reduced-motion', selector: firstMotion.selector, declaration: firstMotion.declaration }
}

/** Template blocks with their absolute source offsets. */
function collectStyleBlocks(text) {
  const blocks = []
  for (const span of templateSpans(text)) {
    const body = stripCssComments(span.body)
    for (const block of parseBlocks(body)) blocks.push({ ...block, base: span.bodyStart })
  }
  return blocks
}

/** All violations in one block: declarations, hover, and the block line. */
function blockViolations(context) {
  const selector = context.block.selectorPath.concat(context.block.selector).join(' ').replace(/\s+/g, ' ').trim()
  const line = lineOf(context.text, context.block.base + context.block.selectorStart)
  const found = scanDeclarations({ ...context, selector })
  const own = selectorsOf(context.block.selector.replace(/\s+/g, ' '))
  found.push(...hoverViolations(context.file, line, own, context))
  return found
}

/**
 * Violations in one style module.
 *
 * @param {string} file Repo-relative POSIX path.
 * @param {string} text Module source.
 * @returns {Array<{file: string, line: number, rule: string, selector: string, declaration: string}>}
 */
export function moduleViolations(file, text) {
  const blocks = collectStyleBlocks(text)
  const selectors = blocks.flatMap((block) => selectorsOf(block.selector))
  const focusSignatures = new Set(
    selectors.filter((selector) => /:focus-(?:visible|within)\b/.test(selector)).map(stateSignature),
  )
  const context = {
    file,
    text,
    tokenFile: TOKEN_FILE.test(file),
    sharedRing: hasSharedFocusRing(selectors),
    focusSignatures,
    reportedHover: new Set(),
    state: { firstMotion: null },
  }
  const violations = []
  for (const block of blocks) violations.push(...blockViolations({ ...context, block }))
  const reduced = reducedMotionViolation(file, context.state.firstMotion, blocks)
  if (reduced !== null) violations.push(reduced)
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

/** Style modules to scan: caller-supplied fixtures, or the tree. */
function readStyleSources(root, styleFiles) {
  if (styleFiles !== undefined && styleFiles !== null) return styleFiles
  return walkFiles(root, STYLE_ROOT, '.ts')
    .map((rel) => [rel, readFileSync(resolve(root, rel), 'utf8')])
    .filter(([rel, text]) => isStyleModule(rel, text))
}

/** Component files to scan: caller-supplied fixtures, or the tree. */
function readComponentSources(root, componentFiles) {
  if (componentFiles !== undefined && componentFiles !== null) return componentFiles
  return walkFiles(root, COMPONENT_ROOT, '.tsx')
    .map((rel) => [rel, readFileSync(resolve(root, rel), 'utf8')])
}

/** Module violations plus the file lists the report prints. */
function collectModuleViolations(sources) {
  const violations = []
  const modules = []
  const tokenFiles = []
  for (const [file, text] of sources) {
    if (TOKEN_FILE.test(file)) tokenFiles.push(file)
    modules.push(file)
    violations.push(...moduleViolations(file, text))
  }
  return { violations, modules, tokenFiles }
}

/** Focus selectors a component stylesheet really declares. */
function ringSelectorsOfText(text) {
  const selectors = []
  for (const span of templateSpans(text)) {
    for (const block of parseBlocks(stripCssComments(span.body))) {
      for (const selector of selectorsOf(block.selector)) {
        if (FOCUS_PSEUDO.test(selector)) selectors.push(selector)
      }
    }
  }
  return selectors
}

/** Focus selectors from the style modules under the component root. */
function collectRingSelectors(sources) {
  return sources
    .filter(([file]) => file.startsWith(`${COMPONENT_ROOT}/`))
    .flatMap(([, text]) => ringSelectorsOfText(text))
}

/** Component violations plus the file list the report prints. */
function collectComponentViolations(components, ringSelectors) {
  const violations = []
  const componentPaths = []
  for (const [file, text] of components) {
    componentPaths.push(file)
    violations.push(...componentViolations(file, text, ringSelectors))
  }
  return { violations, componentPaths }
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
  const sources = readStyleSources(root, styleFiles)
  const components = readComponentSources(root, componentFiles)
  const module = collectModuleViolations(sources)
  const component = collectComponentViolations(components, collectRingSelectors(sources))
  return {
    violations: [...module.violations, ...component.violations],
    modules: module.modules.sort(),
    tokenFiles: module.tokenFiles.sort(),
    componentFiles: component.componentPaths.sort(),
    componentRootPresent: componentFiles !== undefined && componentFiles !== null ? true : existsSync(resolve(root, COMPONENT_ROOT)),
  }
}

/** A non-blank string is required for review metadata. */
function isBlankString(value) {
  return typeof value !== 'string' || value.trim() === ''
}

/** A positive integer is required for counts. */
function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0
}

/** Whether a baseline entry's file is one concrete path. */
function invalidEntryFile(file) {
  return typeof file !== 'string' || file === '' || file.includes('*')
}

/** The entry's path, rule and count. */
function entryIdentityProblems(entry, label) {
  const problems = []
  if (invalidEntryFile(entry.file)) {
    problems.push(`${label}: file must be one concrete path; wildcards and directories are not an exception`)
  }
  if (!RULE_IDS.includes(entry.rule)) problems.push(`${label}: rule must be one of ${RULE_IDS.join(', ')}`)
  if (!isPositiveInteger(entry.count)) problems.push(`${label}: count must be a positive integer`)
  return problems
}

/** The reviewed reason/owner/retirement fields on one entry. */
function entryMetadataProblems(entry, label) {
  return ['reason', 'owner', 'retireWhen']
    .filter((field) => isBlankString(entry[field]))
    .map((field) => `${label}: ${field} is required; an exception without one is a permanent waiver`)
}

/** One frozen selector name and its positive count. */
function selectorEntryProblems(label, selector, count) {
  const problems = []
  if (selector.trim() === '' || selector.includes('*')) {
    problems.push(`${label}: selector "${selector}" must be concrete; wildcards are not an exception`)
  }
  if (!isPositiveInteger(count)) problems.push(`${label}: selector "${selector}" needs a positive count`)
  return problems
}

/** Whether an entry's selectors value is the required plain object. */
function validSelectorMap(selectors) {
  if (selectors === null || selectors === undefined) return false
  if (typeof selectors !== 'object') return false
  return !Array.isArray(selectors)
}

/** The selector map and its sum, which must equal the entry count. */
function selectorMapProblems(entry, label) {
  if (!validSelectorMap(entry.selectors)) {
    return [`${label}: selectors must be an object mapping each frozen selector to its count`]
  }
  const problems = []
  let sum = 0
  for (const [selector, count] of Object.entries(entry.selectors)) {
    problems.push(...selectorEntryProblems(label, selector, count))
    if (isPositiveInteger(count)) sum += count
  }
  if (Number.isInteger(entry.count) && sum !== entry.count) {
    problems.push(`${label}: count=${entry.count} does not equal the ${sum} selector counts`)
  }
  return problems
}

/** Problems and duplicate key for one baseline entry. */
function entryProblems(entry, index) {
  const label = `${BASELINE_PATH} entries[${index}]`
  if (entry === null || typeof entry !== 'object') return { problems: [`${label}: must be an object`], key: null }
  return {
    problems: [
      ...entryIdentityProblems(entry, label),
      ...entryMetadataProblems(entry, label),
      ...selectorMapProblems(entry, label),
    ],
    key: `${entry.file}|${entry.rule}`,
  }
}

/** Add one entry's problems; return its duplicate key for the caller's set. */
function addEntryProblems(problems, seen, entry, index) {
  const result = entryProblems(entry, index)
  problems.push(...result.problems)
  if (result.key !== null && seen.has(result.key)) problems.push(`${BASELINE_PATH} entries: repeats ${result.key}`)
  return result.key
}

/** Structural problems in the baseline data itself. */
function baselineShapeProblems(baseline) {
  if (baseline === null || typeof baseline !== 'object' || !Array.isArray(baseline.entries)) {
    return [`${BASELINE_PATH}: must be an object with an entries array`]
  }
  const problems = []
  const seen = new Set()
  baseline.entries.forEach((entry, index) => {
    const key = addEntryProblems(problems, seen, entry, index)
    if (key !== null) seen.add(key)
  })
  return problems
}

/** Index current violations by `file|rule` and then selector. */
function pushFrozen(frozen, violation) {
  const key = `${violation.file}|${violation.rule}`
  const bySelector = frozen.get(key) ?? new Map()
  frozen.set(key, bySelector)
  const items = bySelector.get(violation.selector) ?? []
  items.push(violation)
  bySelector.set(violation.selector, items)
}

function frozenIndex(violations) {
  const frozen = new Map()
  for (const violation of violations) pushFrozen(frozen, violation)
  return frozen
}

/** One report line for a violation and the reason it is red. */
function violationProblem(item, context) {
  return `${item.file}:${item.line} · ${item.rule} · ${item.selector} · ${item.declaration} — ${context}. Fix: ${RULES[item.rule]}`
}

/** Selector-level problems for one entry plus the tree's total for it. */
function selectorProblems(entry, actualSelectors) {
  const problems = []
  let total = 0
  for (const [selector, items] of actualSelectors) {
    total += items.length
    const allowed = entry.selectors[selector] ?? 0
    const context = allowed === 0
      ? 'new violation; the baseline is not a waiver'
      : `${items.length} violation(s) for this selector, baseline freezes ${allowed}`
    for (const item of items.slice(allowed)) problems.push(violationProblem(item, context))
  }
  return { problems, total }
}

/** Selectors the baseline freezes that the tree no longer holds. */
function missingSelectorProblems(entry, actualSelectors) {
  return Object.keys(entry.selectors)
    .filter((selector) => !actualSelectors.has(selector))
    .map((selector) => `${entry.file} · ${entry.rule} · "${selector}" — baseline selector matches nothing (renamed or removed); drop it from selectors`)
}

/** One baseline entry against the tree. */
function baselineEntryProblems(entry, frozen) {
  const actualSelectors = frozen.get(`${entry.file}|${entry.rule}`)
  if (actualSelectors === undefined) {
    return [`${entry.file} · ${entry.rule} — baseline count=${entry.count} matches nothing (file renamed or violations gone); delete the entry`]
  }
  const { problems, total } = selectorProblems(entry, actualSelectors)
  problems.push(...missingSelectorProblems(entry, actualSelectors))
  if (total < entry.count) {
    problems.push(`${entry.file} · ${entry.rule} — baseline count=${entry.count} but the tree holds ${total}; lower the count in the same commit`)
  }
  return problems
}

/** Violations whose file+rule has no baseline entry. */
function extraEntryProblems(frozen, tolerated) {
  const problems = []
  for (const [key, bySelector] of frozen) {
    if (tolerated.has(key)) continue
    for (const items of bySelector.values()) problems.push(violationProblem(items[0], 'new violation; the baseline is not a waiver'))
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
  const shape = baselineShapeProblems(baseline)
  if (shape.length > 0) return shape
  const tolerated = new Map(baseline.entries.map((entry) => [`${entry.file}|${entry.rule}`, entry]))
  const frozen = frozenIndex(violations)
  return [
    ...baseline.entries.flatMap((entry) => baselineEntryProblems(entry, frozen)),
    ...extraEntryProblems(frozen, tolerated),
  ]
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
 * The guard entry point used by `npm run check:repo-rules`.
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
