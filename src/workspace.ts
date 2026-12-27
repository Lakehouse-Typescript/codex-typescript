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

class SearchLimit extends Error {}

function readText(file: string, budget?: { remaining: number }) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > maxSize || stat.nlink !== 1)
      throw new Error('Expected a regular, single-link file up to 1 MiB')
    if (budget) {
      if (stat.size > budget.remaining) throw new SearchLimit()
      budget.remaining -= stat.size
    }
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

type Rules = Array<{ prefix: string; matcher: ReturnType<typeof ignore> }>
function rules(dir: string, prefix: string, inherited: Rules): Rules {
  const file = join(dir, '.gitignore')
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return inherited
  return [...inherited, { prefix, matcher: ignore().add(readText(file).text) }]
}

function excluded(path: string, stack: Rules) {
  for (let i = stack.length - 1; i >= 0; i--) {
    const { prefix, matcher } = stack[i]!
    const match = matcher.test(path.slice(prefix.length))
    if (match.ignored) return true
    if (!match.unignored) continue
    // Each matcher checks parents too. Carry a re-included directory through
    // ancestor matchers so their file rules still apply inside it.
    if (path.endsWith('/')) {
      for (const parent of stack.slice(0, i)) {
        const relative = path.slice(parent.prefix.length)
        if (parent.matcher.ignores(relative)) parent.matcher.add('!/' + relative.replace(/[?*\[\]]/g, '\\$&'))
      }
    }
    return false
  }
  return false
}

function excerpt(line: string, index: number, length: number) {
  if (index + length <= 300) return bounded(line, 300)
  let start = Math.max(0, index - Math.min(100, Math.max(0, 300 - length)))
  if ((line.codePointAt(start - 1) ?? 0) > 0xffff) start++
  return (start ? '…' : '') + bounded(line.slice(start), 300)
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
    let stack: Rules = []
    let prefix = ''
    for (const [i, part] of parts.entries()) {
      stack = rules(dir, prefix, stack)
      dir = join(dir, part)
      const stat = lstatSync(dir, { throwIfNoEntry: false })
      const parent = directory || i < parts.length - 1
      prefix += part + (parent ? '/' : '')
      if (excluded(prefix, stack)) throw new Error('Path is ignored')
      if (!stat && allowMissing) continue
      if (!stat || (parent ? !stat.isDirectory() : !stat.isFile()))
        throw new Error('Expected a regular workspace file through real directories')
    }
    return { file: dir, stack }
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

  readFile(path: string) {
    return readText(this.resolve(path).file)
  }

  read(path: string, start: number, count: number) {
    integer(start, 'start')
    integer(count, 'count', 500)
    return bounded(
      this.readFile(path)
        .text.split('\n')
        .slice(start - 1, start + count - 1)
        .map((s, i) => `${start + i}: ${s}`)
        .join('\n'),
    )
  }

  list(query?: string, offset = 0, scope = '.') {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Expected a nonnegative integer offset')
    if (query !== undefined && !query) throw new Error('Supply a literal search string')
    const results: string[] = []
    let scanned = 0,
      hits = 0
    const budget = { remaining: 32 * maxSize }
    const root = this.root
    const start = scope === '.' ? '' : scope + '/'
    const inherited = start ? this.resolve(scope, false, true).stack : []
    function walk(prefix: string, stack: Rules): boolean {
      const dir = join(root, prefix)
      const nested = rules(dir, prefix, stack)
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (++scanned > 50000) return false
        if (blocked.test(entry.name) || /[\\\x00-\x1f\x7f]/u.test(entry.name)) continue
        const path = prefix + entry.name + (entry.isDirectory() ? '/' : '')
        if (excluded(path, nested)) continue
        if (entry.isDirectory()) {
          if (!walk(path, nested)) return false
        } else if (entry.isFile()) {
          if (query === undefined) {
            if (hits++ >= offset) results.push(path)
          } else {
            let text: string
            try {
              text = readText(join(root, path), budget).text
            } catch (error) {
              if (error instanceof SearchLimit) return false
              continue
            }
            for (const [i, line] of text.split('\n').entries()) {
              const index = line.indexOf(query)
              if (index >= 0 && hits++ >= offset)
                results.push(`${path}:${i + 1}: ${excerpt(line, index, query.length)}`)
              if (results.length > 100) return false
            }
          }
          if (results.length > 100) return false
        }
      }
      return true
    }
    const complete = walk(start, inherited)
    const nextOffset = results.length > 100 ? offset + 100 : null
    return JSON.stringify({ results: results.slice(0, 100), nextOffset, complete })
  }

  prepare(path: string, kind: Extract<Approval, { type: 'edit' }>['kind'], before: string, after: string) {
    const { file } = this.resolve(path, kind === 'add')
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
