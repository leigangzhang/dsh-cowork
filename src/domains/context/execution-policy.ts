/**
 * Pure execution-point rules shared by the tool guard, the wait tool, and the
 * `gates heavy:rerun` command.
 *
 * The module knows nothing about a host: it turns one pending tool call (a tool
 * name plus parsed arguments) or one shell command into a refusal, and it
 * renders the model-facing denial text. The adapter that reads the host session
 * lives in `src/platform/execution-guard.ts`; the filesystem and subprocess
 * seams live in `src/tools/` and `tools/gates/rerun.mjs`.
 *
 * The shell scanner is deliberately small. It removes quoting so data such as
 * `echo "sleep 60"` is not a sleep command, splits on the shell operators that
 * start a new command, and reads only the command position. A quoted program
 * executed by a shell (`bash -c "sleep 60"`) and a command built at runtime are
 * outside what a text scanner can decide; the PR records that limit instead of
 * claiming a sandbox.
 */
import { createHash } from 'node:crypto'

/** Prefix every refusal starts with, so the model can tell policy from failure. */
export const EXECUTION_DENIAL_PREFIX = '【cowork:execution-policy】'

/** Tools that run a shell command. */
export const BASH_TOOL_NAME = 'bash'

/** The two file tools whose absence marks a read-only member. */
export const WRITE_TOOL_NAMES: readonly string[] = Object.freeze(['write', 'edit'])

/** A refused wait pattern: a bare sleep or a loop that sleeps. */
export type WaitFinding = 'sleep' | 'polling-loop'

/** A refused mutation on a read-only member. */
export type WriteFinding = 'file-write' | 'git-commit' | 'git-push'

/** One shell command in a compound command, with its quoting removed. */
export interface ShellSegment {
  /** The command text split into words; quoted whitespace stays inside one word. */
  readonly words: readonly string[]
}

/** Words that introduce a command without being the command itself. */
const SHELL_KEYWORDS = new Set([
  'do', 'then', 'else', 'elif', 'if', 'while', 'until', 'for', '!', '{', '}', '(', ')',
])

/** Wrappers that run the word after them. */
const WRAPPERS = new Set(['command', 'exec', 'env', 'nice', 'nohup', 'time'])

/** Programs whose only purpose is to write the filesystem. */
const WRITE_COMMANDS = new Set([
  'chmod', 'chown', 'cp', 'dd', 'install', 'ln', 'mkdir', 'mv', 'rm', 'rmdir', 'tee', 'touch', 'truncate',
])

/** `git` global options that take a separate value. */
const GIT_VALUE_OPTIONS = new Set([
  '--attr-source', '--config-env', '--exec-path', '--git-dir', '--namespace', '--super-prefix', '--work-tree',
])

/** `gh` global options that take a separate value. */
const GH_VALUE_OPTIONS = new Set(['-H', '-R', '--hostname', '--repo'])

/** A variable assignment prefix such as `FOO=bar`. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u

/** A redirection whose target is not a file and therefore writes nothing. */
const HARMLESS_REDIRECT_TARGET = /^(?:&\d+|\/dev\/(?:null|stdout|stderr|tty))$/u

/** The last path component of one command word. */
function basename(word: string): string {
  const parts = word.split('/')
  return parts[parts.length - 1] ?? word
}

/**
 * The command word of one segment.
 *
 * Assignments, leading shell keywords, wrapper commands, and their options are
 * skipped so `do sleep 5` and `command sleep 5` read as `sleep`. A wrapper
 * option that takes a separate value is not modelled; that can hide a command
 * from this scanner but never invent one.
 */
function commandVerb(words: readonly string[]): string | undefined {
  for (const word of words) {
    if (word === '') continue
    if (SHELL_KEYWORDS.has(word)) continue
    if (ASSIGNMENT.test(word)) continue
    if (WRAPPERS.has(basename(word))) continue
    if (word.startsWith('-')) continue
    return basename(word)
  }
  return undefined
}

/** Mutable state of one shell scan; one object avoids a six-argument helper chain. */
interface ShellScan {
  readonly command: string
  index: number
  words: string[]
  segments: ShellSegment[]
  word: string
  inWord: boolean
  quote: '"' | "'" | '`' | null
}

/** Finish the current word when one is open. */
function pushWord(state: ShellScan): void {
  if (!state.inWord) return
  state.words.push(state.word)
  state.word = ''
  state.inWord = false
}

/** Finish the current segment when it has any word. */
function pushSegment(state: ShellScan): void {
  pushWord(state)
  if (state.words.length > 0) state.segments.push({ words: state.words })
  state.words = []
}

/** Consume one character inside an open quote; false when no quote is open. */
function scanInsideQuote(state: ShellScan): boolean {
  if (state.quote === null) return false
  const char = state.command[state.index] as string
  if (char === state.quote) {
    state.quote = null
    return true
  }
  if (state.quote === '"' && char === '\\' && state.index + 1 < state.command.length) {
    state.index += 1
    state.word += state.command[state.index]
    state.inWord = true
    return true
  }
  state.word += char
  state.inWord = true
  return true
}

/** Consume a backslash escape outside quotes; false when the next character is not one. */
function scanEscape(state: ShellScan): boolean {
  if (state.command[state.index] !== '\\' || state.index + 1 >= state.command.length) return false
  state.index += 1
  state.word += state.command[state.index]
  state.inWord = true
  return true
}

/** Open one quote; false for any other character. */
function scanQuoteOpen(state: ShellScan): boolean {
  const char = state.command[state.index]
  if (char !== '"' && char !== "'" && char !== '`') return false
  state.quote = char
  state.inWord = true
  return true
}

/** Skip a comment to the end of its line; false when this character does not start one. */
function scanComment(state: ShellScan): boolean {
  if (state.command[state.index] !== '#' || state.inWord) return false
  while (state.index + 1 < state.command.length && state.command[state.index + 1] !== '\n') state.index += 1
  return true
}

/** End a segment at a shell operator; false for any other character. */
function scanBoundary(state: ShellScan): boolean {
  const char = state.command[state.index]
  if (char !== '\n' && char !== ';' && char !== '|' && char !== '&') return false
  pushSegment(state)
  return true
}

/** Add one ordinary character to the current word. */
function scanLiteral(state: ShellScan): void {
  const char = state.command[state.index] as string
  if (char === ' ' || char === '\t' || char === '\r') {
    pushWord(state)
    return
  }
  state.word += char
  state.inWord = true
}

/**
 * Split one shell command into segments of unquoted words.
 *
 * Quoted spans stay data: their whitespace and operators do not split the
 * command and their content is not read as a program. Comments end at the
 * newline. `&&`, `||`, `|`, `;`, `&`, and newline all start a new command.
 */
export function shellSegments(command: string): ShellSegment[] {
  const state: ShellScan = { command, index: 0, words: [], segments: [], word: '', inWord: false, quote: null }
  while (state.index < command.length) {
    if (scanInsideQuote(state) || scanEscape(state) || scanQuoteOpen(state) || scanComment(state) || scanBoundary(state)) {
      state.index += 1
      continue
    }
    scanLiteral(state)
    state.index += 1
  }
  pushSegment(state)
  // A trailing backslash or quote makes the scan ambiguous; the words seen so
  // far still stand, and an unknown command stays allowed.
  return state.segments
}

/** Whether a compound command contains a shell loop construct. */
function hasLoop(segments: readonly ShellSegment[]): boolean {
  return segments.some((segment) => segment.words.some(
    (word) => word === 'while' || word === 'until' || word === 'for',
  ))
}

/** Whether any segment runs `sleep`. */
function hasSleep(segments: readonly ShellSegment[]): boolean {
  return segments.some((segment) => commandVerb(segment.words) === 'sleep')
}

/**
 * The refused wait pattern in one shell command, or `null`.
 *
 * A loop that sleeps is reported as the polling loop it is, so the refusal can
 * name the alternative once. Every other sleep command is reported as a sleep.
 */
export function waitFindingOfCommand(command: string): WaitFinding | null {
  const segments = shellSegments(command)
  if (!hasSleep(segments)) return null
  return hasLoop(segments) ? 'polling-loop' : 'sleep'
}

/** Whether one segment runs `gh run rerun` in a command position. */
function runsGhRerun(segment: ShellSegment): boolean {
  const words = [...segment.words]
  const at = words.findIndex((word) => basename(word) === 'gh')
  if (at < 0) return false
  const positional: string[] = []
  for (let index = at + 1; index < words.length; index += 1) {
    const word = words[index] as string
    if (word.startsWith('-')) {
      if (GH_VALUE_OPTIONS.has(word)) index += 1
      continue
    }
    positional.push(word)
  }
  return positional[0] === 'run' && positional[1] === 'rerun'
}

/** Whether one shell command bypasses the rerun counter with a direct `gh` call. */
export function directRerunOfCommand(command: string): boolean {
  return shellSegments(command).some(runsGhRerun)
}

/**
 * The index of the first non-option word, skipping the global options `git`
 * accepts before its subcommand. A value-taking long option consumes its value;
 * a short option is assumed to stand alone unless it is `-C`/`-c`.
 */
function skipGitOptions(words: readonly string[], start: number): number {
  let index = start
  while (index < words.length) {
    const word = words[index] as string
    if (!word.startsWith('-') || word.length === 1) return index
    if (word.startsWith('--')) {
      index += word.includes('=') || !GIT_VALUE_OPTIONS.has(word) ? 1 : 2
      continue
    }
    index += word === '-C' || word === '-c' ? 2 : 1
  }
  return index
}

/** The first `git` subcommand of one segment, skipping global options. */
function gitSubcommand(segment: ShellSegment): string | undefined {
  const at = segment.words.findIndex((word) => basename(word) === 'git')
  if (at < 0) return undefined
  return segment.words[skipGitOptions(segment.words, at + 1)]
}

/** A redirection in one segment that writes a file. */
function redirectsToFile(words: readonly string[]): boolean {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] as string
    if (!word.includes('>')) continue
    if (/^\d*>&\d+$/u.test(word)) continue
    if (/^\d*&?>>?\|?$/u.test(word)) {
      const target = words[index + 1]
      if (target === undefined || HARMLESS_REDIRECT_TARGET.test(target)) continue
      return true
    }
    const attached = /^\d*&?>>?\|?(\S+)$/u.exec(word)
    if (attached === null) continue
    const target = attached[1] as string
    if (HARMLESS_REDIRECT_TARGET.test(target)) continue
    return true
  }
  return false
}

/** Whether one segment edits a file in place. */
function editsInPlace(segment: ShellSegment): boolean {
  const verb = commandVerb(segment.words)
  if (verb !== 'sed' && verb !== 'perl') return false
  return segment.words.some((word) => word === '-i' || word.startsWith('-i.') || word === '--in-place')
}

/** The mutation one shell command performs, or `null`. */
export function writeFindingOfCommand(command: string): WriteFinding | null {
  const segments = shellSegments(command)
  for (const segment of segments) {
    const subcommand = gitSubcommand(segment)
    if (subcommand === 'push') return 'git-push'
    if (subcommand === 'commit') return 'git-commit'
  }
  for (const segment of segments) {
    if (editsInPlace(segment)) return 'file-write'
    if (redirectsToFile(segment.words)) return 'file-write'
    const verb = commandVerb(segment.words)
    if (verb !== undefined && WRITE_COMMANDS.has(verb)) return 'file-write'
  }
  return null
}

/** The command string of one bash call, or `null` for any other call. */
export function bashCommandOf(toolName: string, args: unknown): string | null {
  if (toolName !== BASH_TOOL_NAME) return null
  if (args === null || typeof args !== 'object') return null
  const command = (args as { command?: unknown }).command
  return typeof command === 'string' ? command : null
}

/** Sort object keys recursively so equal arguments serialize identically. */
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) sorted[key] = canonicalValue(record[key])
    return sorted
  }
  return value
}

/** One stable, bounded string for a tool argument value. */
export function canonicalArguments(args: unknown): string {
  const serialized = JSON.stringify(canonicalValue(args))
  return serialized === undefined ? 'undefined' : serialized
}

/**
 * The identity of one tool request: a digest, so the duplicate store never
 * retains an unbounded copy of the arguments.
 */
export function requestFingerprint(toolName: string, args: unknown): string {
  return createHash('sha256')
    .update(`${toolName}\u0000${canonicalArguments(args)}`, 'utf8')
    .digest('hex')
}

/** Cut text to a bounded single line for a refusal. */
function bounded(text: string, max: number): string {
  const flat = text.replace(/\s+/gu, ' ').trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, max - 1)}…`
}

/** The refusal for a sleep or a sleeping polling loop. */
export function waitDenial(finding: WaitFinding): string {
  const detected = finding === 'polling-loop'
    ? '检测到包含 sleep 的轮询循环'
    : '检测到 sleep 等待'
  return `${EXECUTION_DENIAL_PREFIX}${detected}，已拒绝。等待 CI、PR 检查或会话事件不要用 sleep/轮询：调用 cowork_wait 等待工具（target=github-run / pr-checks / session-event），或把长命令放后台（run_in_background）再用一次 gh run watch <id> --exit-status；这两种方式都在工具内等待，不消耗模型轮次。`
}

/** The refusal for a direct `gh run rerun`. */
export function directRerunDenial(): string {
  return `${EXECUTION_DENIAL_PREFIX}直接 gh run rerun 被拒绝。重跑 heavy 运行统一走 npm run gates -- heavy:rerun <runId>：该子命令按运行 id 计数，第一次直接重跑，第二次需要一次性审批（调度会话用 cowork_approval_list 与 cowork_approval_decide 放行）。`
}

/** The refusal for a write attempted by a read-only member. */
export function readOnlyDenial(finding: WriteFinding): string {
  const label = finding === 'git-push' ? 'git push' : finding === 'git-commit' ? 'git commit' : '写文件'
  return `${EXECUTION_DENIAL_PREFIX}只读/verify-only 成员不能执行 ${label}。这个会话可见的工具面没有 write/edit（成员工具策略只读），因此仓库与远端都不能改；把需要的修改写成 finding 交给实现者，或只用只读命令取证。`
}

/** The refusal for repeating a request this session already had denied. */
export function repeatedDenial(toolName: string, previousReason: string): string {
  return `${EXECUTION_DENIAL_PREFIX}同一会话里这个请求（工具 ${toolName}，参数规范化后完全一致）已经被拒绝过一次，本次直接拒绝。上次原因：${bounded(previousReason, 400)} 换一种方案，或把已尝试的命令、拒绝信息与未决问题报告给调度会话/用户；不要原样重提。`
}
