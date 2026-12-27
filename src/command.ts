import { spawn } from 'node:child_process'
import { integer } from './util.js'

export async function runCommand(root: string, command: string, timeout: number, signal?: AbortSignal) {
  if (process.platform !== 'linux') throw new Error('Isolated commands require Linux with Bubblewrap')
  if (!command.trim() || command.length > 16000) throw new Error('Supply a command up to 16000 characters')
  integer(timeout, 'commandTimeoutMs')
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
    if (output.length > 24000) output = output.slice(0, 24000) + '\n[truncated]'
    if (timedOut) output += '\n[command timed out]'
    return { exit_code: timedOut ? 124 : (code ?? 1), aggregated_output: output }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', kill)
  }
}
