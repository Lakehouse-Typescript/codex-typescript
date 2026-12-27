import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ResponseInput } from 'openai/resources/responses/responses'
import type { ThreadInfo } from './types.js'

export interface Session extends ThreadInfo {
  version: 1
  endpoint: string
  history: ResponseInput
}

const validId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

export class History {
  constructor(private readonly directory: string) {}

  private path(id: string) {
    if (!validId.test(id)) throw new Error('Invalid thread id')
    return join(this.directory, id + '.json')
  }

  load(id: string): Session {
    const data = JSON.parse(readFileSync(this.path(id), 'utf8'))
    if (
      data?.version !== 1 ||
      data.id !== id ||
      (data.api !== 'chat' && data.api !== 'responses') ||
      !Array.isArray(data.history) ||
      typeof data.updatedAt !== 'string' ||
      typeof data.model !== 'string' ||
      typeof data.title !== 'string'
    )
      throw new Error('Invalid thread data')
    return data
  }

  private *entries(root: string, endpoint: string) {
    let files: string[]
    try {
      files = readdirSync(this.directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const file of files) {
      if (!file.endsWith('.json') || !validId.test(file.slice(0, -5))) continue
      try {
        const session = this.load(file.slice(0, -5))
        if (session.workingDirectory === root && session.endpoint === endpoint) {
          const { id, workingDirectory, api, model, updatedAt, title } = session
          const time = Date.parse(updatedAt)
          if (Number.isFinite(time))
            yield { time, info: { id, workingDirectory, api, model, updatedAt, title } }
        }
      } catch {
        continue
      }
    }
  }

  list(root: string, endpoint: string): ThreadInfo[] {
    return [...this.entries(root, endpoint)].sort((a, b) => b.time - a.time).map(({ info }) => info)
  }

  latest(root: string, endpoint: string) {
    let newest: ThreadInfo | undefined
    let newestTime = -Infinity
    for (const { time, info } of this.entries(root, endpoint)) {
      if (time > newestTime) {
        newest = info
        newestTime = time
      }
    }
    return newest
  }

  lock(id: string) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const file = this.path(id) + '.lock'
    try {
      closeSync(openSync(file, 'wx', 0o600))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new Error(`Thread is busy. Lock file: ${file}`)
      throw error
    }
    return () => rmSync(file, { force: true })
  }

  save(session: Session) {
    const path = this.path(session.id)
    const temp = path + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temp, JSON.stringify(session), { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temp, path)
    } finally {
      rmSync(temp, { force: true })
    }
  }
}
