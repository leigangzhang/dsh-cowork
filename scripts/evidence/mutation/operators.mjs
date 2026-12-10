/**
 * The mutation operators: parse one TypeScript source file into AST mutants.
 *
 * M1's decision record (`.agents/notes/implemented/testing/2026-12-09-mutation-testing.md`
 * §2) owns the operator table and the exclusions; this module only implements
 * it. Every mutant names the node it replaces, so the ledger can record the
 * exact file/line/column and the changed-line filter can decide whether to run
 * it.
 *
 * The module is pure: it reads no files and spawns nothing. `collectMutants`
 * parses the source text once, `applyMutation` rewrites that text, and
 * `mutantFingerprint` identifies a site across line-number moves.
 */

import { createHash } from 'node:crypto'
import ts from 'typescript'

export { MUTATION_OPERATORS } from './operator-names.mjs'

/** The operator name and replacement for one binary token kind. */
const BINARY_SWAPS = new Map([
  [ts.SyntaxKind.LessThanToken, { operator: 'comparison-boundary', replacement: '<=' }],
  [ts.SyntaxKind.LessThanEqualsToken, { operator: 'comparison-boundary', replacement: '<' }],
  [ts.SyntaxKind.GreaterThanToken, { operator: 'comparison-boundary', replacement: '>=' }],
  [ts.SyntaxKind.GreaterThanEqualsToken, { operator: 'comparison-boundary', replacement: '>' }],
  [ts.SyntaxKind.EqualsEqualsEqualsToken, { operator: 'equality-negation', replacement: '!==' }],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, { operator: 'equality-negation', replacement: '===' }],
  [ts.SyntaxKind.AmpersandAmpersandToken, { operator: 'logical', replacement: '||' }],
  [ts.SyntaxKind.BarBarToken, { operator: 'logical', replacement: '&&' }],
  [ts.SyntaxKind.PlusToken, { operator: 'arithmetic', replacement: '-' }],
  [ts.SyntaxKind.MinusToken, { operator: 'arithmetic', replacement: '+' }],
])

/**
 * Collapse whitespace so a fingerprint survives formatting-only edits.
 *
 * @param {string} text Source fragment.
 * @returns {string} Whitespace-normalized text.
 */
export function normalizeFragment(text) {
  return String(text).replace(/\s+/gu, ' ').trim()
}

/**
 * The stable identity of one mutation site.
 *
 * M1 §5 defines it as the operator, the replaced fragment, and the enclosing
 * statement. The statement keeps two syntactically identical sites apart, and
 * dropping every line number is what lets a registration survive a shift.
 *
 * @param {{operator: string, fragment: string, statement: string}} site Site parts.
 * @returns {string} First 16 hex characters of the SHA-256 digest.
 */
export function mutantFingerprint({ operator, fragment, statement }) {
  const digest = createHash('sha256')
    .update(`${operator}\0${normalizeFragment(fragment)}\0${normalizeFragment(statement)}`)
    .digest('hex')
  return digest.slice(0, 16)
}

/**
 * Parse one source file with the TypeScript parser.
 *
 * @param {string} file Repo-relative file name (it selects the script kind).
 * @param {string} source Source text.
 * @returns {import('typescript').SourceFile} Parsed source.
 */
export function parseSource(file, source) {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

/**
 * Whether a parsed source has a syntax error.
 *
 * @param {import('typescript').SourceFile} sourceFile Parsed source.
 * @returns {boolean} True when the parser reported a diagnostic.
 */
export function hasParseErrors(sourceFile) {
  return (sourceFile.parseDiagnostics ?? []).length > 0
}

/**
 * The nearest enclosing statement of a node, or the node itself when it has no
 * statement ancestor (an initializer still sits inside a statement in practice).
 *
 * @param {import('typescript').Node} node Syntax node.
 * @returns {import('typescript').Node} Enclosing statement.
 */
function enclosingStatement(node) {
  let current = /** @type {import('typescript').Node | undefined} */ (node)
  while (current !== undefined && !ts.isStatement(current)) current = current.parent
  return current ?? node
}

/** Whether a statement leaves its scope immediately. */
function isJumpStatement(node) {
  return ts.isReturnStatement(node) || ts.isThrowStatement(node)
}

/** Whether a condition is already the boolean literal a mutation would write. */
function isBooleanLiteral(node, value) {
  return node.kind === (value === 'true' ? ts.SyntaxKind.TrueKeyword : ts.SyntaxKind.FalseKeyword)
}

/**
 * Build one mutant from the node whose text is replaced.
 *
 * @param {object} context Parsed-source context.
 * @param {import('typescript').Node} target Node whose text is replaced.
 * @param {string} operator Operator name.
 * @param {string} replacement Replacement text.
 * @param {import('typescript').Node} [fragmentNode] Node whose text names the replaced fragment (defaults to target).
 * @returns {object} Mutant record.
 */
function makeMutant(context, target, operator, replacement, fragmentNode = target) {
  const { file, sourceFile } = context
  const start = target.getStart(sourceFile)
  const end = target.getEnd()
  const startPosition = sourceFile.getLineAndCharacterOfPosition(start)
  const endPosition = sourceFile.getLineAndCharacterOfPosition(end)
  const fragment = fragmentNode.getText(sourceFile)
  const statementNode = enclosingStatement(target)
  const statement = statementNode.getText(sourceFile)
  const statementStart = sourceFile.getLineAndCharacterOfPosition(statementNode.getStart(sourceFile)).line + 1
  const statementEnd = sourceFile.getLineAndCharacterOfPosition(statementNode.getEnd()).line + 1
  return {
    file,
    line: startPosition.line + 1,
    column: startPosition.character + 1,
    endLine: endPosition.line + 1,
    endColumn: endPosition.character + 1,
    operator,
    fingerprint: mutantFingerprint({ operator, fragment, statement }),
    start,
    end,
    replacement,
    fragment,
    statement,
    statementStartLine: statementStart,
    statementEndLine: statementEnd,
  }
}

/**
 * Emit the two condition replacements for one condition node.
 *
 * A condition already written as a boolean literal only yields the other one:
 * replacing `true` with `true` would be a no-op mutant, not a mutation.
 *
 * @param {object} context Parsed-source context.
 * @param {import('typescript').Node | undefined} condition Condition node.
 * @param {object[]} mutants Output array.
 * @returns {void}
 */
function emitConditions(context, condition, mutants) {
  if (condition === undefined) return
  if (!isBooleanLiteral(condition, 'true')) {
    mutants.push(makeMutant(context, condition, 'condition-true', 'true'))
  }
  if (!isBooleanLiteral(condition, 'false')) {
    mutants.push(makeMutant(context, condition, 'condition-false', 'false'))
  }
}

/**
 * Every mutant of one parsed file.
 *
 * @param {{file: string, source: string}} input File name and source text.
 * @returns {object[]} Mutants sorted by source position.
 * @throws {Error} When the source itself has a syntax error.
 */
export function collectMutants({ file, source }) {
  const sourceFile = parseSource(file, source)
  if (hasParseErrors(sourceFile)) throw new Error(`${file}: cannot parse the source for mutation`)
  const context = { file, sourceFile }
  const mutants = []
  const visit = (node) => {
    collectNodeMutants(context, node, mutants)
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return mutants.sort((left, right) => left.start - right.start)
}

/**
 * Add the mutants whose target is this node, if any.
 *
 * @param {object} context Parsed-source context.
 * @param {import('typescript').Node} node Syntax node.
 * @param {object[]} mutants Output array.
 * @returns {void}
 */
function collectNodeMutants(context, node, mutants) {
  collectBinaryMutant(context, node, mutants)
  collectLogicalNotMutant(context, node, mutants)
  collectConditionMutants(context, node, mutants)
  collectBooleanReturnMutant(context, node, mutants)
  collectDeleteGuardMutant(context, node, mutants)
  collectDeleteCallMutant(context, node, mutants)
}

/** A binary operator swap, plus the `??` fallback removal. */
function collectBinaryMutant(context, node, mutants) {
  if (!ts.isBinaryExpression(node)) return
  const swap = BINARY_SWAPS.get(node.operatorToken.kind)
  if (swap !== undefined) {
    mutants.push(makeMutant(context, node.operatorToken, swap.operator, swap.replacement, node))
  }
  if (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    mutants.push(makeMutant(context, node, 'nullish-fallback', node.left.getText(context.sourceFile)))
  }
}

/** Removing the `!` of a prefix negation. */
function collectLogicalNotMutant(context, node, mutants) {
  if (!ts.isPrefixUnaryExpression(node) || node.operator !== ts.SyntaxKind.ExclamationToken) return
  mutants.push(makeMutant(context, node, 'logical-not', node.operand.getText(context.sourceFile)))
}

/** Replacing an `if`/loop/ternary condition with `true` or `false`. */
function collectConditionMutants(context, node, mutants) {
  if (ts.isIfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) {
    emitConditions(context, node.expression, mutants)
    return
  }
  if (ts.isForStatement(node)) {
    emitConditions(context, node.condition, mutants)
    return
  }
  if (ts.isConditionalExpression(node)) emitConditions(context, node.condition, mutants)
}

/** Flipping a literal boolean return value. */
function collectBooleanReturnMutant(context, node, mutants) {
  if (!ts.isReturnStatement(node) || node.expression === undefined) return
  const expression = node.expression
  if (expression.kind === ts.SyntaxKind.TrueKeyword) {
    mutants.push(makeMutant(context, expression, 'boolean-return-flip', 'false'))
  } else if (expression.kind === ts.SyntaxKind.FalseKeyword) {
    mutants.push(makeMutant(context, expression, 'boolean-return-flip', 'true'))
  }
}

/**
 * Deleting an `if (...) return/throw` guard without an `else`.
 *
 * The probe found that deleting a guard which owns further side effects stops
 * being a guard mutation, so only a jump statement (or a block holding exactly
 * one) qualifies. Keeping the block itself for the multi-statement case would
 * also change the return type of the enclosing function, which is a different
 * operator.
 */
function collectDeleteGuardMutant(context, node, mutants) {
  if (!ts.isIfStatement(node) || node.elseStatement !== undefined) return
  const then = node.thenStatement
  const guard = isJumpStatement(then) || (ts.isBlock(then) && then.statements.length === 1 && isJumpStatement(then.statements[0]))
  if (guard) mutants.push(makeMutant(context, node, 'delete-guard', ''))
}

/** Whether an expression statement is a bare call (or an awaited call). */
function isCallStatement(node) {
  if (!ts.isExpressionStatement(node)) return false
  const expression = node.expression
  if (ts.isCallExpression(expression)) return true
  return ts.isAwaitExpression(expression) && ts.isCallExpression(expression.expression)
}

/**
 * Deleting a call statement that returns nothing.
 *
 * Only a call owned directly by a block or the source file is deleted: an
 * unbraced `if (...) foo()` would lose its body and turn a behavioural mutant
 * into a syntax error.
 */
function collectDeleteCallMutant(context, node, mutants) {
  if (!isCallStatement(node)) return
  const parent = node.parent
  if (!(ts.isBlock(parent) || ts.isSourceFile(parent))) return
  mutants.push(makeMutant(context, node, 'delete-call', ''))
}

/**
 * The text one mutant produces for the original source.
 *
 * @param {string} source Original source text.
 * @param {object} mutant Mutant record.
 * @returns {string} Mutated source text.
 */
export function applyMutation(source, mutant) {
  return `${source.slice(0, mutant.start)}${mutant.replacement}${source.slice(mutant.end)}`
}

/**
 * Whether a mutant's line falls inside any changed-line range.
 *
 * @param {{line: number}} mutant Mutant record.
 * @param {Array<{start: number, end: number}>} ranges Inclusive line ranges, 1-based.
 * @returns {boolean} True when the mutant touches a changed line.
 */
export function inChangedLines(mutant, ranges) {
  return ranges.some((range) => mutant.line >= range.start && mutant.line <= range.end)
}

/**
 * The new-file line ranges of a unified diff (`git diff --unified=0`).
 *
 * A deletion hunk has no new lines (`+start,0`), so it produces no range: there
 * is no line of the file to mutate. Removed lines are covered by the surrounding
 * change only when the diff keeps a replacement line.
 *
 * @param {string} diff Unified diff text.
 * @returns {Array<{start: number, end: number}>} Inclusive 1-based ranges.
 */
export function parseDiffLineRanges(diff) {
  const ranges = []
  for (const line of String(diff).split('\n')) {
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(line)
    if (match === null) continue
    const start = Number(match[1])
    const count = match[2] === undefined ? 1 : Number(match[2])
    if (count > 0) ranges.push({ start, end: start + count - 1 })
  }
  return ranges
}
