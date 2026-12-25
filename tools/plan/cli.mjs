#!/usr/bin/env node
/**
 * `npm run dev:plan -- <command>` entry.
 *
 * Read-only commands over `.plan/<KEY>.lock.json` snapshots:
 *   validate [KEY|file]  schemaVersion, structure, checksum, validatePlanDraft
 *   show <KEY|file> [--json]  validated tasks, dependencies, completion
 *
 * A bare KEY always resolves to `.plan/<KEY>.lock.json`; an argument is a file
 * path only when it contains `/` or `\`, or ends with `.json`.
 * Exit codes: 0 pass, 1 validation failure, 2 usage or IO error.
 * Neither command writes a file.
 */
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { decodeSnapshotBytes } from './decode.mjs'
import { boundedQuote } from './format.mjs'
import { validateSnapshot } from './snapshot.mjs'

const EXIT_OK = 0
const EXIT_INVALID = 1
const EXIT_USAGE = 2
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const USAGE = '用法: npm run dev:plan -- <validate [KEY|文件] | show <KEY|文件> [--json]>'

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFilePathArgument(target) {
  return target.includes('/') || target.includes('\\') || target.endsWith('.json')
}

function validateTargetArgument(target) {
  if (target === null) return null
  if (isFilePathArgument(target)) return target
  if (!KEY_PATTERN.test(target)) throw new Error(`KEY 格式无效: ${boundedQuote(target)}`)
  return target
}

function parseValidateArgs(rest) {
  const hasFlag = rest.some((argument) => argument.startsWith('-'))
  if (hasFlag || rest.length > 1) throw new Error('validate 只接受一个可选的 KEY 或文件参数')
  return { command: 'validate', target: validateTargetArgument(rest[0] ?? null), json: false }
}

function parseShowArgs(rest) {
  const json = rest.includes('--json')
  const unknown = rest.find((argument) => argument.startsWith('-') && argument !== '--json')
  if (unknown !== undefined) throw new Error(`未知选项: ${unknown}`)
  const positionals = rest.filter((argument) => !argument.startsWith('-'))
  if (positionals.length !== 1) throw new Error('show 需要一个 KEY 或文件参数')
  return { command: 'show', target: validateTargetArgument(positionals[0]), json }
}

function parseCommand(argv) {
  const [command, ...rest] = argv
  if (command === 'validate') return parseValidateArgs(rest)
  if (command === 'show') return parseShowArgs(rest)
  throw new Error('未知命令')
}

function resolveSnapshotPath(root, target) {
  if (isFilePathArgument(target)) return resolve(root, target)
  return resolve(root, '.plan', `${target}.lock.json`)
}

function keyFromFileName(file) {
  const name = basename(file)
  if (!name.endsWith('.lock.json')) return null
  const key = name.slice(0, -'.lock.json'.length)
  return KEY_PATTERN.test(key) ? key : null
}

function expectedKeyForFile(file) {
  if (basename(dirname(file)) !== '.plan') return undefined
  const key = keyFromFileName(file)
  return key === null ? undefined : key
}

function isOutsideRepo(root, resolved) {
  const rel = relative(root, resolved)
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return true
  return false
}

function repoRelativeSegments(root, repoPath) {
  const trimmed = repoPath.replace(/\/+$/u, '')
  if (trimmed === '') return null
  const resolved = resolve(root, trimmed)
  if (resolved === root || isOutsideRepo(root, resolved)) return null
  return relative(root, resolved).split('/')
}

function lstatOrNull(path) {
  try {
    return lstatSync(path)
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

function canDescend(stats) {
  return stats.isDirectory() && !stats.isSymbolicLink()
}

function probeSegments(root, segments) {
  let current = root
  const lastIndex = segments.length - 1
  for (let index = 0; index < lastIndex; index += 1) {
    current = join(current, segments[index])
    const stats = lstatOrNull(current)
    if (stats === null || !canDescend(stats)) return false
  }
  return lstatOrNull(join(current, segments[lastIndex])) !== null
}

function pathExistsInRepo(root, repoPath) {
  const segments = repoRelativeSegments(root, repoPath)
  if (segments === null) return false
  return probeSegments(root, segments)
}

function formatIssue(issue) {
  const label = issue.severity === 'error' ? '错误' : '警告'
  return `${label} ${issue.code} ${issue.path}: ${issue.message}`
}

function issueView(issues) {
  return {
    errors: issues.filter((issue) => issue.severity === 'error'),
    warnings: issues.filter((issue) => issue.severity === 'warning'),
  }
}

function isUsableKey(parsed) {
  return isPlainObject(parsed) && typeof parsed.key === 'string' && parsed.key !== ''
}

function labelOf(parsed, file) {
  return isUsableKey(parsed) ? parsed.key : basename(file)
}

function validateFile(file, root) {
  let bytes
  try {
    bytes = readFileSync(file)
  } catch (error) {
    return { ioError: error }
  }
  const decoded = decodeSnapshotBytes(bytes)
  if (!decoded.ok) return { parsed: null, result: { ok: false, issues: [decoded.issue] } }
  const result = validateSnapshot(decoded.value, {
    pathExists: (repoPath) => pathExistsInRepo(root, repoPath),
    expectedKey: expectedKeyForFile(file),
  })
  return { parsed: decoded.value, result }
}

function snapshotFiles(root) {
  const directory = resolve(root, '.plan')
  let names
  try {
    names = readdirSync(directory)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  return names
    .filter((name) => name.endsWith('.lock.json'))
    .sort()
    .map((name) => resolve(directory, name))
}

function printResult(label, result) {
  const { errors, warnings } = issueView(result.issues)
  if (errors.length === 0) process.stdout.write(`通过 ${label}\n`)
  else process.stdout.write(`失败 ${label}: ${errors.length} 个错误\n`)
  for (const issue of errors) process.stdout.write(`${formatIssue(issue)}\n`)
  for (const issue of warnings) process.stdout.write(`${formatIssue(issue)}\n`)
}

function checkTarget(root, target) {
  const file = resolveSnapshotPath(root, target)
  const checked = validateFile(file, root)
  if (checked.ioError !== undefined) {
    process.stderr.write(`dev:plan: ${file}: ${checked.ioError.message}\n`)
    return null
  }
  return { file, ...checked }
}

function validateSingle(root, target) {
  const checked = checkTarget(root, target)
  if (checked === null) return EXIT_USAGE
  printResult(labelOf(checked.parsed, checked.file), checked.result)
  return checked.result.ok ? EXIT_OK : EXIT_INVALID
}

function validateAll(files, root) {
  let failed = false
  for (const file of files) {
    const checked = validateFile(file, root)
    if (checked.ioError !== undefined) return { ioError: checked.ioError, file }
    printResult(labelOf(checked.parsed, file), checked.result)
    failed = failed || !checked.result.ok
  }
  return { failed }
}

function validateNoTarget(root) {
  const files = snapshotFiles(root)
  if (files.length === 0) {
    process.stdout.write('没有快照\n')
    return EXIT_OK
  }
  const result = validateAll(files, root)
  if (result.ioError !== undefined) {
    process.stderr.write(`dev:plan: ${result.file}: ${result.ioError.message}\n`)
    return EXIT_USAGE
  }
  return result.failed ? EXIT_INVALID : EXIT_OK
}

function runValidate(root, target) {
  return target === null ? validateNoTarget(root) : validateSingle(root, target)
}

function finishText(finish) {
  if (finish === null) return '未完成'
  return `已完成 ${finish.at} 由 ${finish.by} head ${finish.headSha}`
}

function canonicalFinish(finish) {
  if (finish === null) return null
  return { at: finish.at, by: finish.by, headSha: finish.headSha }
}

function showPayload(snapshot) {
  return {
    key: snapshot.key,
    title: snapshot.title,
    goal: snapshot.goal,
    tasks: snapshot.tasks.map((task) => ({
      key: task.key,
      title: task.title,
      dependsOn: task.dependsOn,
      finish: canonicalFinish(task.finish),
    })),
  }
}

function printShow(snapshot, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(showPayload(snapshot), null, 2)}\n`)
    return
  }
  const lines = [
    `快照 ${snapshot.key}`,
    `标题 ${snapshot.title}`,
    `目标 ${snapshot.goal}`,
    `任务 ${snapshot.tasks.length}`,
  ]
  for (const task of snapshot.tasks) {
    lines.push(`- ${task.key}: ${task.title}`)
    lines.push(`  依赖: ${task.dependsOn.length === 0 ? '无' : task.dependsOn.join(', ')}`)
    lines.push(`  状态: ${finishText(task.finish)}`)
  }
  process.stdout.write(`${lines.join('\n')}\n`)
}

function reportErrors(issues) {
  for (const issue of issues) process.stderr.write(`${formatIssue(issue)}\n`)
}

function runShow(root, target, json) {
  const checked = checkTarget(root, target)
  if (checked === null) return EXIT_USAGE
  const { errors, warnings } = issueView(checked.result.issues)
  if (errors.length > 0) {
    reportErrors(errors)
    return EXIT_INVALID
  }
  reportErrors(warnings)
  printShow(checked.parsed, json)
  return EXIT_OK
}

function main(argv) {
  let parsed
  try {
    parsed = parseCommand(argv)
  } catch (error) {
    process.stderr.write(`dev:plan: ${error.message}\n${USAGE}\n`)
    return EXIT_USAGE
  }
  const root = process.cwd()
  try {
    if (parsed.command === 'validate') return runValidate(root, parsed.target)
    return runShow(root, parsed.target, parsed.json)
  } catch (error) {
    process.stderr.write(`dev:plan: ${error.message}\n`)
    return EXIT_USAGE
  }
}

process.exitCode = main(process.argv.slice(2))
