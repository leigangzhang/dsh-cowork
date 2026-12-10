/**
 * The synchronous project-memory read behind the `cowork:memory` prompt
 * section (M2, kept beside the other project-file reads).
 *
 * `src/platform/memory-prompt.ts` owns the section registration and cache and
 * stays free of IO; this module reads the three memory files the section
 * injects. The section provider is synchronous, so the reads are too.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { MEMORY_FILES, MEMORY_KINDS, memoryFilePath, parseMemoryFile, renderMemoryBlock } from '../domains/memory/memory.js'
import type { MemoryInjectInput } from '../domains/memory/memory.js'
import type { MemoryRender } from './memory-prompt.js'

/**
 * Render the project memory block for one repository.
 *
 * Synchronous by contract: the system-prompt provider is synchronous, so the
 * three files are read with `readFileSync`. A missing file is empty memory; any
 * other read failure disables injection for this prompt rather than quoting a
 * half-read file. The digest is the sha1 of the rendered text, which is what
 * lets the section cache its output until the memory actually changes.
 */
export function renderProjectMemory(repoPath: string): MemoryRender | null {
  const inputs: MemoryInjectInput[] = []
  for (const kind of MEMORY_KINDS) {
    let content = ''
    try {
      content = readFileSync(memoryFilePath(repoPath, kind), 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null
    }
    inputs.push({ kind, entries: parseMemoryFile(kind, MEMORY_FILES[kind], content).entries })
  }
  const block = renderMemoryBlock(inputs)
  if (block.text === '') return null
  const text = `Project memory for ${repoPath}:\n\n${block.text}`
  return { text, digest: createHash('sha1').update(text).digest('hex') }
}
