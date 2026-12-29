/** Preview a v1 draft from stdin against a pinned ledger in the current Task checkout. */
import { EXIT_INVALID, EXIT_OK } from './cli-write.mjs'

export function handoff(args) {
  const [planId, taskId, id, runId, digest, output] = args
  if (args.length < 5 || args.length > 6 || (output !== undefined && output !== '--json')) {
    throw new Error('用法: handoff <KEY> <TASK> <ID> <RUN_ID> <SHA256> [--json]，从标准输入读取交接 JSON')
  }
  return { command: 'handoff', target: { planId, taskId, id }, runId, digest, json: output === '--json' }
}

async function readDraft(stdin, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of stdin) {
    size += chunk.length
    if (size > limit) throw new Error('交接单过大')
    chunks.push(chunk)
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks))
}

export async function runHandoff(root, parsed, io) {
  const { MAX_HANDOFF_BYTES, renderHandoffMarkdown } = await import('./handoff.mjs')
  const { verifyHandoff } = await import('./handoff-evidence.mjs')
  const input = await readDraft(io.stdin ?? process.stdin, MAX_HANDOFF_BYTES)
  let result
  try {
    result = verifyHandoff(root, input, parsed.target, parsed.runId, parsed.digest)
  } catch (error) {
    const message = error.code ? '请核对仓库、文件及账本可读性' : error.message
    io.stderr.write('handoff: ' + message + '\n')
    return EXIT_INVALID
  }
  if (!result.ok) {
    const [issue] = result.errors
    io.stderr.write(issue.field + ' ' + issue.message + '\n')
    return EXIT_INVALID
  }
  io.stdout.write(parsed.json ? JSON.stringify(result.value, null, 2) + '\n' : renderHandoffMarkdown(result.value))
  return EXIT_OK
}
