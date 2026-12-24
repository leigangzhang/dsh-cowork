/**
 * Nightly issue GitHub lifecycle: list, create, update, comment, and close.
 */
import { spawnSync } from 'node:child_process'
import { NIGHTLY_WORKFLOWS } from './nightly-issue-render.mjs'

/** Author logins that the nightly token can create issues as. */
const BOT_AUTHOR_LOGINS = ['github-actions[bot]', 'app/github-actions']

/** Run one gh command and fail with its stderr context. */
function checkedGh(args, env) {
  const result = spawnSync('gh', args, { encoding: 'utf8', env })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    const detail = String(result.stderr ?? '').trim()
    throw new Error(`gh ${args[0] ?? ''} failed${detail === '' ? ` (status ${String(result.status)})` : `: ${detail}`}`)
  }
  return String(result.stdout ?? '').trim()
}

/** Parse one gh issue list JSON payload into issue records. */
function parseIssueList(raw) {
  const text = String(raw ?? '').trim()
  let parsed
  try {
    parsed = text === '' ? [] : JSON.parse(text)
  } catch (error) {
    throw new Error(`gh issue list returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!Array.isArray(parsed)) throw new Error('gh issue list did not return an array')
  const issues = parsed
    .filter((issue) => issue !== null && typeof issue === 'object' && Number.isInteger(issue.number))
    .map((issue) => ({
      number: issue.number,
      author: issueAuthorLogin(issue),
      createdAt: typeof issue.createdAt === 'string' ? issue.createdAt : '',
    }))
  return issues.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.number - left.number)
}

/** The author login of one issue record. */
function issueAuthorLogin(issue) {
  if (typeof issue.author === 'string') return issue.author
  return typeof issue.author?.login === 'string' ? issue.author.login : ''
}

/** List every open issue with the label, newest first. */
export function openIssues(env, label) {
  const raw = checkedGh([
    'issue', 'list', '--label', label, '--state', 'open', '--limit', '1000',
    '--json', 'number,author,createdAt',
  ], env)
  return parseIssueList(raw)
}

/** Author logins the current token may close issues as. */
export function tokenLogins(env) {
  const logins = new Set(BOT_AUTHOR_LOGINS)
  if (env.GITHUB_ACTIONS === 'true') return logins
  const login = checkedGh(['api', 'user', '--jq', '.login'], env).trim()
  if (login !== '') logins.add(login)
  return logins
}


/** Comment the recovery run and commit and close the bot-authored issues. */
export function recoverIssue({ issues, env, log, workflow, runUrl, headSha }) {
  if (issues.length === 0) {
    log(`no open ${workflow} issue`)
    return 'clean'
  }
  const allowed = tokenLogins(env)
  const body = `Nightly \`${workflow}\` passed again on \`main\`.\n\nRun: ${runUrl}\nCommit: ${headSha}\nClosing; the next failure opens a new issue so an open issue always means main is red.`
  let closed = 0
  for (const issue of issues) {
    if (!allowed.has(issue.author)) {
      log(`::warning::leaving ${workflow} issue #${String(issue.number)} open: author ${issue.author || 'unknown'} is not the nightly bot`)
      continue
    }
    checkedGh(['issue', 'comment', String(issue.number), '--body', body], env)
    checkedGh(['issue', 'close', String(issue.number), '--reason', 'completed'], env)
    log(`commented and closed ${workflow} issue #${String(issue.number)}`)
    closed += 1
  }
  return closed > 0 ? 'recovered' : 'clean'
}

/** Open or update the issue for a red night. */
export function publishIssue({ existing, options, workflow, env, log, body }) {
  const description = NIGHTLY_WORKFLOWS[workflow]?.description ?? `${workflow} failed on main`
  checkedGh(['label', 'create', options.label, '--force', '--description', description], env)
  if (existing !== null) {
    log(`updating ${options.label} issue #${String(existing.number)}`)
    checkedGh(['issue', 'edit', String(existing.number), '--title', options.title, '--body', body], env)
    checkedGh(['issue', 'comment', String(existing.number), '--body', body], env)
    return 'updated'
  }
  log(`creating the ${options.label} issue`)
  checkedGh(['issue', 'create', '--title', options.title, '--body', body, '--label', options.label], env)
  return 'created'
}
