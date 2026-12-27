import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import type { CommandExecutor, CommandRequest, CommandResult } from './types.js'
import { bounded, integer } from './util.js'

function validate(command: string, timeout: number) {
  if (!command.trim() || command.length > 16000 || command.includes('\0'))
    throw new Error('Supply a command up to 16000 characters without NUL bytes')
  integer(timeout, 'commandTimeoutMs')
}

export async function runWithExecutor(
  executor: CommandExecutor,
  request: Omit<CommandRequest, 'signal'>,
  turn?: AbortSignal,
): Promise<CommandResult> {
  validate(request.command, request.timeoutMs)
  turn?.throwIfAborted()
  const deadline = new AbortController()
  const signal = turn ? AbortSignal.any([turn, deadline.signal]) : deadline.signal
  const timer = setTimeout(() => deadline.abort(), request.timeoutMs)
  // Release the turn even if a backend ignores cancellation or settles late.
  const cancelled = Promise.withResolvers<void>()
  const listener = addAbortListener(signal, () => cancelled.resolve())
  try {
    const result = await Promise.race([executor.execute({ ...request, signal }), cancelled.promise])
    signal.throwIfAborted()
    if (!result) throw new TypeError('Missing command result')
    // Only these fields may enter events, history and provider requests.
    const { exit_code, aggregated_output } = result
    if (!Number.isSafeInteger(exit_code) || typeof aggregated_output !== 'string')
      throw new TypeError('Invalid command result')
    return { exit_code, aggregated_output: bounded(aggregated_output) }
  } catch {
    turn?.throwIfAborted()
    if (deadline.signal.aborted) return { exit_code: 124, aggregated_output: '[command timed out]' }
    // Transport exceptions can contain private backend diagnostics.
    throw new Error('Command executor failed')
  } finally {
    clearTimeout(timer)
    listener[Symbol.dispose]()
  }
}

export async function runCommand(root: string, command: string, timeout: number, signal?: AbortSignal) {
  if (process.platform !== 'linux') throw new Error('Isolated commands require Linux with Bubblewrap')
  validate(command, timeout)
  signal?.throwIfAborted()
  const args = [
    '--unshare-user',
    '--unshare-all',
    '--disable-userns',
    '--die-with-parent',
    '--new-session',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--overlay-src',
    root,
    '--tmp-overlay',
    '/work',
    '--chdir',
    '/work',
    '--clearenv',
    '--setenv',
    'PATH',
    '/usr/bin:/bin:/usr/local/bin',
    '--setenv',
    'HOME',
    '/tmp',
    '--setenv',
    'LANG',
    'C.UTF-8',
    '--',
    '/bin/sh',
    '-c',
    command,
  ]
  const child = spawn('/usr/bin/bwrap', args, { env: {}, stdio: ['ignore', 'pipe', 'pipe'] })
  let timedOut = false
  const kill = () => {
    child.kill('SIGKILL')
  }
  const timer = setTimeout(() => {
    timedOut = true
    kill()
  }, timeout)
  signal?.addEventListener('abort', kill, { once: true })
  let output = ''
  const capture = (s: string) => {
    if (output.length <= 24000) output += s.slice(0, 24001 - output.length)
  }
  child.stdout.setEncoding('utf8').on('data', capture)
  child.stderr.setEncoding('utf8').on('data', capture)
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    signal?.throwIfAborted()
    output = bounded(output)
    if (timedOut) output += '\n[command timed out]'
    return { exit_code: timedOut ? 124 : (code ?? 1), aggregated_output: output }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', kill)
  }
}
