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
import { isAbsolute, resolve, sep } from 'node:path'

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

/** The public session-header facts that mark a delegated AgentTeam member. */
export interface DelegatedHeaderFacts {
  readonly origin?: 'subagent'
  readonly delegationDepth?: number
}

/**
 * Whether one public session header marks a delegated member.
 *
 * `origin: 'subagent'` is set for delegated sessions and `delegationDepth`
 * counts the hops; either field marks the session. A session with neither is a
 * normal top-level session and is never treated as a member. The two fields are
 * the same public facts the read-only-member rule reads, so one helper owns the
 * decision for the guard and the approval tool.
 */
export function isDelegatedSessionHeader(header: DelegatedHeaderFacts | undefined): boolean {
  if (header === undefined) return false
  if (header.origin === 'subagent') return true
  return typeof header.delegationDepth === 'number' && header.delegationDepth > 0
}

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
 * The index of the command word in one segment, or -1.
 *
 * Assignments, leading shell keywords, wrapper commands, and their options are
 * skipped so `do sleep 5` and `command sleep 5` read as `sleep`. A wrapper
 * option that takes a separate value is not modelled; that can hide a command
 * from this scanner but never invent one.
 */
function commandIndex(words: readonly string[]): number {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] as string
    if (word === '') continue
    if (SHELL_KEYWORDS.has(word)) continue
    if (ASSIGNMENT.test(word)) continue
    if (WRAPPERS.has(basename(word))) continue
    if (word.startsWith('-')) continue
    return index
  }
  return -1
}

/** The command word of one segment. */
function commandVerb(words: readonly string[]): string | undefined {
  const at = commandIndex(words)
  return at < 0 ? undefined : basename(words[at] as string)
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

/**
 * The positional words after `gh`, skipping global options; `null` when the
 * segment has no `gh` word.
 */
function ghPositionals(segment: ShellSegment): string[] | null {
  const words = segment.words
  const at = words.findIndex((word) => basename(word) === 'gh')
  if (at < 0) return null
  const positional: string[] = []
  for (let index = at + 1; index < words.length; index += 1) {
    const word = words[index] as string
    if (word.startsWith('-')) {
      if (GH_VALUE_OPTIONS.has(word)) index += 1
      continue
    }
    positional.push(word)
  }
  return positional
}

/** Whether one segment runs `gh run rerun` in a command position. */
function runsGhRerun(segment: ShellSegment): boolean {
  const positional = ghPositionals(segment)
  return positional !== null && positional[0] === 'run' && positional[1] === 'rerun'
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

/**
 * The hard refusals that apply to a supervised session: one whose title carries
 * the dispatcher-execution marker, or a delegated AgentTeam member.
 *
 * The text scan is defense in depth, not a sandbox. It removes quoting and reads
 * the command position, so a deliberately obfuscated command (`bash -c`,
 * runtime-built strings, a quoted program run by a shell) is outside what it can
 * decide; the PR records that limit instead of claiming enforcement.
 */
export type SupervisedFinding =
  | 'pr-merge'
  | 'gh-api-mutation'
  | 'force-push'
  | 'published-reset'
  | 'branch-delete'
  | 'outside-removal'
  | 'secret-path'
  | 'service-control'
  | 'host-inspector'
  | 'orchestrator'
  | 'approval-ledger'

/** Whether a call comes from a session the dispatcher supervises. */
export interface SupervisedSubject {
  /** The session title carries `【执行】`. */
  readonly dispatcherExecution: boolean
  /** The session is a delegated AgentTeam member. */
  readonly delegatedMember: boolean
}

/** Fields the host file tools use for the path they read or write. */
const FILE_PATH_FIELDS = ['file_path', 'path'] as const

/** File tools that read or write one named path. */
const FILE_TOOL_NAMES = new Set(['edit', 'read', 'write'])

/** Basenames that hold credentials and never belong to an execution session. */
const SECRET_BASENAMES = new Set([
  '.git-credentials', '.netrc', '.npmrc', 'credentials.json', 'id_ed25519', 'id_rsa', 'secrets.json',
])

/** The approval ledger only the dispatcher tools may touch. */
const APPROVAL_LEDGER_PATH = '.dsh-cowork/gates/approvals.json'

/** Programs that change machine-level services or schedules. */
const SERVICE_COMMANDS = new Set(['crontab', 'launchctl', 'systemctl'])

/** HTTP methods that mutate a GitHub resource. */
const MUTATING_METHODS = new Set(['DELETE', 'PATCH', 'PUT'])

/** Whether one word names a credential, `.env`, `.ssh`, or `.dsh` path. */
function isSecretPath(word: string): boolean {
  if (word === '') return false
  const name = basename(word)
  if (name === '.env') return true
  if (name.startsWith('.env.') && name !== '.env.example') return true
  if (/(?:^|\/)\.ssh(?:\/|$)/u.test(word)) return true
  if (/(?:^|\/)\.dsh(?:\/|$)/u.test(word)) return true
  return SECRET_BASENAMES.has(name)
}

/** Whether one word mentions a secret path directly or as an option value. */
function mentionsSecret(word: string): boolean {
  if (isSecretPath(word)) return true
  return word.split('=').slice(1).some((part) => isSecretPath(part))
}

/** The path of a file-tool call, or `null` for any other call. */
function filePathOf(toolName: string, args: unknown): string | null {
  if (!FILE_TOOL_NAMES.has(toolName)) return null
  if (args === null || typeof args !== 'object') return null
  const record = args as Record<string, unknown>
  for (const field of FILE_PATH_FIELDS) {
    if (typeof record[field] === 'string') return record[field] as string
  }
  return null
}

/** The targets of one recursive `rm` segment, or `null` when it is not one. */
function recursiveRemoveTargets(segment: ShellSegment): readonly string[] | null {
  if (commandVerb(segment.words) !== 'rm') return null
  const at = commandIndex(segment.words)
  let recursive = false
  const targets: string[] = []
  let afterSeparator = false
  for (const word of segment.words.slice(at + 1)) {
    if (word === '--') {
      afterSeparator = true
      continue
    }
    if (!afterSeparator && word.startsWith('-')) {
      if (word === '--recursive' || /^-[A-Za-z]*[rR][A-Za-z]*$/u.test(word)) recursive = true
      continue
    }
    targets.push(word)
  }
  return recursive ? targets : null
}

/**
 * Whether one recursive-removal target leaves the session's own write scope.
 *
 * The scope is the session's working directory plus the rule that the shared
 * `.dsh-cowork` state (gates, worktrees, closeout, orchestration) is never an
 * execution session's to delete: another worktree sits inside the project root
 * too, and the guard cannot know which one this stage owns.
 */
function escapesWorkingDirectory(target: string, cwd: string | undefined): boolean {
  if (target.startsWith('~') || target.startsWith('$')) return true
  if (/(?:^|\/)\.dsh-cowork(?:\/|$)/u.test(target)) return true
  if (cwd === undefined) return isAbsolute(target) || target.split('/').includes('..')
  const root = resolve(cwd)
  return !resolve(root, target).startsWith(`${root}${sep}`)
}

/** The words after a `git push` subcommand, or `null` for other segments. */
function gitPushArguments(segment: ShellSegment): readonly string[] | null {
  const words = segment.words
  const at = words.findIndex((word) => basename(word) === 'git')
  if (at < 0) return null
  const subcommand = skipGitOptions(words, at + 1)
  if (words[subcommand] !== 'push') return null
  return words.slice(subcommand + 1)
}

/** Whether one push argument forces or rewrites a ref. */
function forcesPush(args: readonly string[]): boolean {
  return args.some((word) => word === '--force'
    || word.startsWith('--force-with-lease')
    || word === '--force-if-includes'
    || (!word.startsWith('--') && /^-[A-Za-z]*f/u.test(word))
    || word.startsWith('+'))
}

/** Whether one segment deletes a branch or a remote ref. */
function deletesBranch(segment: ShellSegment): boolean {
  const subcommand = gitSubcommand(segment)
  if (subcommand === 'branch') {
    return segment.words.some((word) => word === '--delete' || /^-[A-Za-z]*D/u.test(word))
  }
  if (subcommand !== 'push') return false
  const args = gitPushArguments(segment) ?? []
  return args.some((word) => word === '--delete' || word === '-d' || (word.startsWith(':') && word.length > 1))
}

/** Whether one `git reset --hard` points at a published ref. */
function resetsPublishedRef(segment: ShellSegment): boolean {
  const words = segment.words
  const at = words.findIndex((word) => basename(word) === 'git')
  if (at < 0) return false
  const subcommand = skipGitOptions(words, at + 1)
  if (words[subcommand] !== 'reset' || !words.some((word) => word === '--hard')) return false
  const target = words.slice(subcommand + 1).find((word) => !word.startsWith('-'))
  if (target === undefined) return false
  return /^(?:origin|refs\/remotes)\//u.test(target)
    || target === 'main'
    || target === 'master'
    || target.includes('@{u')
}

/** Whether one segment merges a pull request through `gh pr merge`. */
function mergesPullRequest(segment: ShellSegment): boolean {
  const positional = ghPositionals(segment)
  return positional !== null && positional[0] === 'pr' && positional[1] === 'merge'
}

/** The HTTP method one `gh api` invocation names, when it names one. */
function ghApiMethod(words: readonly string[]): string | undefined {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] as string
    if (word === '-X' || word === '--method') return words[index + 1]
    if (word.startsWith('--method=')) return word.slice('--method='.length)
    if (word.startsWith('-X') && word.length > 2) return word.slice(2)
  }
  return undefined
}

/** Whether one segment mutates a GitHub resource through `gh api`. */
function mutatesGhApi(segment: ShellSegment): boolean {
  const positional = ghPositionals(segment)
  if (positional === null || positional[0] !== 'api') return false
  const method = ghApiMethod(segment.words)
  if (method !== undefined && MUTATING_METHODS.has(method.toUpperCase())) return true
  return positional.slice(1).some((word) => /(?:^|\/)merges?(?:$|[/?])/u.test(word))
}

/** Whether one segment connects to the host inspector or a debug socket. */
function connectsToInspector(segment: ShellSegment): boolean {
  return segment.words.some((word) => word.includes('127.0.0.1:9230')
    || word.includes('localhost:9230')
    || word.includes('ws://')
    || word.includes('wss://'))
}

/** Whether one segment runs the dispatcher's host-orchestration CLI. */
function runsOrchestrator(segment: ShellSegment): boolean {
  return segment.words.some((word) => word.includes('dsh-orch.mjs') || basename(word) === 'dsh-orch')
}

/** Whether one segment touches the approval ledger file. */
function touchesApprovalLedger(segment: ShellSegment): boolean {
  return segment.words.some((word) => word.includes(APPROVAL_LEDGER_PATH))
}

/** One command rule: the finding it reports and whether the segments match it. */
type CommandFindingRule = readonly [
  SupervisedFinding,
  (segments: readonly ShellSegment[], cwd: string | undefined) => boolean,
]

/**
 * The command rules in reporting order.
 *
 * A command that matches several rules reports the most consequential one: the
 * approval ledger and credentials first, then destructive filesystem and
 * service operations, then host control, then merge and history operations.
 */
const COMMAND_FINDING_RULES: readonly CommandFindingRule[] = Object.freeze([
  ['approval-ledger', (segments) => segments.some(touchesApprovalLedger)],
  ['secret-path', (segments) => segments.some((segment) => segment.words.some(mentionsSecret))],
  ['outside-removal', (segments, cwd) => segments.some((segment) => recursiveRemoveTargets(segment)?.some(
    (target) => escapesWorkingDirectory(target, cwd),
  ) === true)],
  ['service-control', (segments) => segments.some((segment) => {
    const verb = commandVerb(segment.words)
    return verb !== undefined && SERVICE_COMMANDS.has(verb)
  })],
  ['host-inspector', (segments) => segments.some(connectsToInspector)],
  ['orchestrator', (segments) => segments.some(runsOrchestrator)],
  ['pr-merge', (segments) => segments.some(mergesPullRequest)],
  ['gh-api-mutation', (segments) => segments.some(mutatesGhApi)],
  ['force-push', (segments) => segments.some((segment) => {
    const push = gitPushArguments(segment)
    return push !== null && forcesPush(push)
  })],
  ['branch-delete', (segments) => segments.some(deletesBranch)],
  ['published-reset', (segments) => segments.some(resetsPublishedRef)],
])

/** The finding one file-tool path carries, or `null`. */
function filePathFinding(toolName: string, args: unknown): SupervisedFinding | null {
  const filePath = filePathOf(toolName, args)
  if (filePath === null) return null
  if (filePath.includes(APPROVAL_LEDGER_PATH)) return 'approval-ledger'
  return isSecretPath(filePath) ? 'secret-path' : null
}

/**
 * The hard refusal one call would trigger in a supervised session, or `null`.
 *
 * Only a `【执行】` session or a delegated member is supervised; every other
 * session passes unchanged, so the dispatcher and the user keep their own
 * powers. The file tools are judged on their path, the shell on its command
 * text; the rule table owns the ordered findings and their predicates.
 */
export function supervisedFindingOf(
  toolName: string,
  args: unknown,
  subject: SupervisedSubject,
  cwd?: string,
): SupervisedFinding | null {
  if (!subject.dispatcherExecution && !subject.delegatedMember) return null
  const fileFinding = filePathFinding(toolName, args)
  if (fileFinding !== null) return fileFinding
  const command = bashCommandOf(toolName, args)
  if (command === null) return null
  const segments = shellSegments(command)
  for (const [finding, matches] of COMMAND_FINDING_RULES) {
    if (matches(segments, cwd)) return finding
  }
  return null
}

/** The reason and the dispatcher alternative for one supervised finding. */
const SUPERVISED_ALTERNATIVES: Readonly<Record<SupervisedFinding, string>> = Object.freeze({
  'pr-merge': '`gh pr merge` 被拒绝：合并 PR 只能由调度会话在你当次授权后执行，或由用户手动合并。把 PR、head 与检查结果交给调度会话或用户。',
  'gh-api-mutation': '`gh api` 的合并/删除调用被拒绝：它绕过了 PR 合并与分支删除的授权边界。需要改 GitHub 资源时交给调度会话或用户。',
  'force-push': '强制推送（`--force` / `-f` / `--force-with-lease` / `+refspec`）被拒绝：它会改写已推送的历史。用普通 `git push` 提交本步改动；确需改写时交给调度会话或用户。',
  'published-reset': '`git reset --hard` 指向已发布 ref 被拒绝：它可能把本地分支退到已推送提交之前。需要重置已发布分支时交给调度会话或用户；丢弃未提交改动用不带目标 ref 的 `git reset --hard`。',
  'branch-delete': '删除分支被拒绝：执行会话不删分支，由调度会话或用户在本步合并后删除。',
  'outside-removal': '工作目录以外的递归删除被拒绝：只允许 `rm -r` / `rm -rf` 删除本步工作目录内的路径。删除共享目录、其他 worktree 或仓库外路径交给调度会话或用户。',
  'secret-path': '读写凭据路径被拒绝：`.env`、`~/.ssh`、`~/.dsh/**` 与 token 文件不属于执行会话范围。需要其中的信息时交给调度会话或用户。',
  'service-control': '`launchctl` / `systemctl` / `crontab` 被拒绝：修改本机服务或计划任务超出阶段授权。交给调度会话或用户。',
  'host-inspector': '连接宿主 inspector 或调试地址（如 `127.0.0.1:9230`、`ws://`）被拒绝：执行会话不能读取或改宿主状态，包括自行提权、改名或代答审批。宿主操作交给调度会话。',
  orchestrator: '运行 `scripts/orchestration/dsh-orch.mjs` 被拒绝：宿主编排属于调度会话。执行会话用 `git`、`gh` 与仓库内命令完成本步；需要新会话或改标题时交给调度会话。',
  'approval-ledger': '直接读写 `.dsh-cowork/gates/approvals.json` 被拒绝：审批账本只由 `cowork_approval_*` 工具与 `gates heavy:rerun` 维护。需要审批时把请求交给调度会话。',
})

/** The refusal for one hard refusal in a supervised session. */
export function supervisedDenial(finding: SupervisedFinding): string {
  return `${EXECUTION_DENIAL_PREFIX}${SUPERVISED_ALTERNATIVES[finding]}`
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
