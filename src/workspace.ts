import { randomUUID } from 'node:crypto'
import {
  constants,
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  chmodSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { createPatch } from 'diff'
import ignore from 'ignore'
import { bounded, integer } from './util.js'
import type { Approval } from './types.js'

const maxSize = 1024 * 1024
const blocked =
  /^(?:\.codex(?:-typescript)?|\.git|\.hg|\.svn|node_modules|\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.gnupg|.*\.(?:pem|key|p12|pfx))$/i

function readText(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > maxSize || stat.nlink !== 1)
      throw new Error('Expected a regular, single-link file up to 1 MiB')
    const data = readFileSync(fd)
    if (data.includes(0)) throw new Error('Binary file')
    return {
      text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data),
      mode: stat.mode & 0o777,
    }
  } finally {
    closeSync(fd)
  }
}

function rules(dir: string) {
  const matcher = ignore()
  const file = join(dir, '.gitignore')
  if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) matcher.add(readText(file).text)
  return matcher
}

type Rules = Array<{ prefix: string; matcher: ReturnType<typeof ignore> }>
function excluded(path: string, stack: Rules) {
  return stack.some(({ prefix, matcher }) => matcher.ignores(path.slice(prefix.length)))
}

export class Workspace {
  readonly root: string
  constructor(root: string) {
    this.root = realpathSync(root)
    if (!lstatSync(this.root).isDirectory()) throw new Error('Expected a workspace directory')
  }

  private resolve(path: string, allowMissing = false, directory = false) {
    const parts = path.split('/')
    if (
      isAbsolute(path) ||
      /[\\\x00-\x1f\x7f]/u.test(path) ||
      parts.some((s) => !s || s === '.' || s === '..' || blocked.test(s))
    )
      throw new Error('Use an allowed relative workspace path')
    let dir = this.root
    const stack: Rules = []
    let prefix = ''
    for (const [i, part] of parts.entries()) {
      stack.push({ prefix, matcher: rules(dir) })
      dir = join(dir, part)
      const stat = lstatSync(dir, { throwIfNoEntry: false })
      const parent = directory || i < parts.length - 1
      prefix += part + (parent ? '/' : '')
      if (excluded(prefix, stack)) throw new Error('Path is ignored')
      if (!stat && allowMissing) continue
      if (!stat || (parent ? !stat.isDirectory() : !stat.isFile()))
        throw new Error('Expected a regular workspace file through real directories')
    }
    return dir
  }

  permitted(path: string) {
    try {
      this.resolve(path, true)
      return true
    } catch {
      return false
    }
  }

  instructions() {
    const name = 'AGENTS.md'
    if (!lstatSync(join(this.root, name), { throwIfNoEntry: false })?.isFile()) return ''
    return bounded(readText(join(this.root, name)).text, 32000)
  }

  read(path: string, start: number, count: number) {
    integer(start, 'start')
    integer(count, 'count', 500)
    return bounded(
      readText(this.resolve(path))
        .text.split('\n')
        .slice(start - 1, start + count - 1)
        .map((s, i) => `${start + i}: ${s}`)
        .join('\n'),
    )
  }

  list(query?: string, offset = 0, scope = '.') {
    integer(offset + 1, 'offset + 1', 50001)
    if (query !== undefined && !query) throw new Error('Supply a literal search string')
    const results: string[] = []
    let scanned = 0,
      hits = 0,
      bytes = 0
    const root = this.root
    const start = scope === '.' ? '' : scope + '/'
    if (start) {
      const location = this.resolve(scope, false, true)
      if (!lstatSync(location).isDirectory()) throw new Error('Expected a directory')
    }
    function walk(prefix: string, stack: Rules): boolean {
      const dir = join(root, prefix)
      const nested = [...stack, { prefix, matcher: rules(dir) }]
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (++scanned > 50000 || bytes > 32 * maxSize) return false
        if (blocked.test(entry.name) || /[\\\x00-\x1f\x7f]/u.test(entry.name)) continue
        const path = prefix + entry.name + (entry.isDirectory() ? '/' : '')
        if (excluded(path, nested)) continue
        if (entry.isDirectory()) {
          if ((!start || start.startsWith(path) || path.startsWith(start)) && !walk(path, nested))
            return false
        } else if (entry.isFile() && path.startsWith(start)) {
          if (query === undefined) {
            if (hits++ >= offset) results.push(path)
          } else {
            let text: string
            try {
              text = readText(join(root, path)).text
            } catch {
              continue
            }
            bytes += Buffer.byteLength(text)
            for (const [i, line] of text.split('\n').entries()) {
              if (line.includes(query) && hits++ >= offset)
                results.push(`${path}:${i + 1}: ${bounded(line, 300)}`)
              if (results.length >= 100) return false
            }
          }
          if (results.length >= 100) return false
        }
      }
      return true
    }
    const complete = walk('', [])
    return JSON.stringify({ results, nextOffset: complete || !results.length ? null : hits, complete })
  }

  prepare(path: string, kind: Extract<Approval, { type: 'edit' }>['kind'], before: string, after: string) {
    const file = this.resolve(path, kind === 'add')
    const current = kind === 'add' ? undefined : readText(file)
    let next = after
    if (kind === 'add') {
      if (before !== '' || lstatSync(file, { throwIfNoEntry: false }))
        throw new Error('Creation requires a new path and empty before text')
    } else if (kind === 'delete') {
      if (before !== current?.text || after !== '')
        throw new Error('Deletion requires the exact whole file in before and empty after')
    } else {
      const text = current!.text
      const index = text.indexOf(before)
      if (
        (before === '' && text !== '') ||
        index < 0 ||
        (before !== '' && text.indexOf(before, index + 1) !== -1)
      )
        throw new Error('Supply a unique exact match for before')
      next = text.slice(0, index) + after + text.slice(index + before.length)
      if (next === text) throw new Error('Edit has no effect')
    }
    if (Buffer.byteLength(next) > maxSize || next.includes('\0') || !next.isWellFormed())
      throw new Error('Expected UTF-8 text up to 1 MiB')
    const diff = createPatch(path, current?.text ?? '', next, '', '', { context: 3, timeout: 1000 })
    if (diff === undefined || diff.length > 100000) throw new Error('Split this change into smaller edits')
    const request: Approval = { type: 'edit', path, kind, diff }
    return {
      request,
      apply: () => {
        this.resolve(path, kind === 'add')
        if (current) {
          const latest = readText(file)
          if (latest.text !== current.text || latest.mode !== current.mode)
            throw new Error('File changed during review. Read it again.')
        }
        if (kind === 'delete') return unlinkSync(file)
        const dir = dirname(file)
        if (kind === 'add') mkdirSync(dir, { recursive: true })
        const temp = join(dir, `.${basename(file).slice(0, 30)}.${randomUUID()}.tmp`)
        const fd = openSync(temp, 'wx', 0o600)
        try {
          try {
            writeFileSync(fd, next)
          } finally {
            closeSync(fd)
          }
          if (current) {
            chmodSync(temp, current.mode)
            renameSync(temp, file)
          } else {
            chmodSync(temp, 0o644 & ~process.umask())
            linkSync(temp, file)
          }
        } finally {
          rmSync(temp, { force: true })
        }
      },
    }
  }
}
