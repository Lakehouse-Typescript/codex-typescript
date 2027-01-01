#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface, type Interface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { reviewPrompt } from './review.js'
import { Codex } from './client.js'
import type { Approval, ThreadOptions, UserInput } from './types.js'
import { clean, integer, message } from './util.js'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const invokedName = process.argv[1]?.split(/[\\/]/).pop() ?? ''
const cliName = Object.hasOwn(manifest.bin, invokedName) ? invokedName : Object.keys(manifest.bin)[0]

const help = `Work on a repository from your terminal

Usage:
  ${cliName} [prompt]                     Start a conversation
  ${cliName} exec [prompt | -]            Run once, reading stdin when omitted
  ${cliName} resume <id> [prompt]         Continue a saved conversation
  ${cliName} fork <id> [prompt]           Branch a saved conversation
  ${cliName} threads                      List saved conversations here
  ${cliName} review [focus]               Inspect the project in read-only mode

Options
  -C, --cd DIR                Workspace directory (default current directory)
  -m, --model NAME            Model name (or OPENAI_MODEL)
      --base-url URL          API base URL (or OPENAI_BASE_URL)
      --api PROTOCOL          responses (default) or chat
      --no-tools              Use only the prompt and conversation
  -s, --sandbox MODE          read-only (default) or workspace-write
      --apply                 Permit unattended edits in workspace-write mode
      --commands              Offer isolated commands for individual review
      --allow-commands        Permit unattended isolated commands
      --command-timeout MS    Per-command timeout (default 30000)
      --timeout MS            Per-request deadline (default 120000)
      --max-steps N           Model requests per turn (default 24)
      --ephemeral             Keep conversation in memory
      --uncommitted           Review staged, unstaged and untracked changes
      --base REF              Review the branch from its common ancestor
      --commit REF            Review one commit
      --last                  Select latest conversation with resume or fork
  -i, --image FILE            Attach a local image (repeatable)
      --output-schema FILE    Require JSON matching the supplied schema
  -o, --output-last-message FILE
                              Save the final answer
      --json                  Emit newline-delimited events
  -h, --help                  Show this help
  -V, --version               Print the installed version

Use OPENAI_API_KEY with the default service, or CODEX_TYPESCRIPT_API_KEY with
a custom endpoint. HTTP is available on loopback. Commands use Linux
Bubblewrap and can read the entire workspace, including ignored files.`

const line = (value: string) => process.stderr.write(clean(value) + '\n')
const json = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n')
const commands = '/new  /threads  /resume ID  /fork ID  /status  /help  /exit'

function terminalMessages() {
  const pending = new Map<string | undefined, string>()
  return {
    delta(id: string | undefined, text: string) {
      if (pending.size && !pending.has(id)) console.log()
      pending.set(id, (pending.get(id) ?? '') + text)
      process.stdout.write(clean(text))
    },
    complete(id: string, text: string) {
      const key = pending.has(id) ? id : undefined
      const shown = pending.get(key) ?? ''
      // Some providers stream several messages together and omit the IDs.
      if (key === undefined && shown.length > text.length && shown.startsWith(text)) {
        pending.set(key, shown.slice(text.length))
        return
      }
      pending.delete(key)
      const remaining = text.startsWith(shown) ? text.slice(shown.length) : '\n' + text
      if (remaining || !pending.size) console.log(clean(remaining))
    },
    interrupt() {
      if (pending.size) console.log()
    },
  }
}

async function main() {
  const { values: v, positionals: words } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'V' },
      cd: { type: 'string', short: 'C' },
      model: { type: 'string', short: 'm' },
      'base-url': { type: 'string' },
      api: { type: 'string' },
      'no-tools': { type: 'boolean' },
      sandbox: { type: 'string', short: 's' },
      apply: { type: 'boolean' },
      commands: { type: 'boolean' },
      'allow-commands': { type: 'boolean' },
      'command-timeout': { type: 'string' },
      timeout: { type: 'string' },
      'max-steps': { type: 'string' },
      ephemeral: { type: 'boolean' },
      uncommitted: { type: 'boolean' },
      base: { type: 'string' },
      commit: { type: 'string' },
      last: { type: 'boolean' },
      image: { type: 'string', short: 'i', multiple: true },
      'output-schema': { type: 'string' },
      'output-last-message': { type: 'string', short: 'o' },
      json: { type: 'boolean' },
    },
  })
  if (v.help) return console.log(help)
  if (v.version) {
    return console.log(manifest.version)
  }
  const exec = words[0] === 'exec'
  if (exec) words.shift()
  const action = ['threads', 'resume', 'fork', 'review'].includes(words[0] ?? '') ? words.shift() : 'start'
  const api = v.api
  if (api !== undefined && api !== 'responses' && api !== 'chat') throw new Error('Choose chat or responses')
  const client = new Codex({
    api,
    timeoutMs: Number(v.timeout ?? 120000),
    baseUrl: v['base-url'],
    model: v.model,
  })
  const list = () => client.listThreads(v.cd)
  const showThreads = () => {
    const threads = list()
    if (!threads.length && !v.json) line('No saved conversations here yet.')
    for (const thread of threads) {
      if (v.json) json(thread)
      else console.log(clean(`${thread.id}  ${thread.updatedAt}  ${thread.title}`))
    }
  }
  if (v.uncommitted || v.base !== undefined || v.commit !== undefined) {
    if (action !== 'review' || v['no-tools'])
      throw new Error('Git targets require review with workspace access')
  }
  const continuation = action === 'resume' || action === 'fork'
  if (v.last && !continuation) throw new Error('Use --last with resume or fork')
  if (action === 'threads') return showThreads()
  if (action === 'resume' && v.ephemeral) throw new Error('Use fork --ephemeral to continue in memory')
  const id = continuation ? (v.last ? client.latestThread(v.cd)?.id : words.shift()) : undefined
  if (continuation && !id) throw new Error('Supply a saved thread id or use --last with a saved conversation')
  const sandboxMode = v.sandbox ?? 'read-only'
  if (sandboxMode !== 'read-only' && sandboxMode !== 'workspace-write')
    throw new Error('Choose read-only or workspace-write')
  if (v.apply && sandboxMode !== 'workspace-write')
    throw new Error('--apply requires --sandbox workspace-write')
  if (action === 'review' && sandboxMode !== 'read-only') throw new Error('Review uses read-only mode')
  const tty = Boolean(process.stdin.isTTY && process.stderr.isTTY && !v.json)
  const chat = tty && !exec && action !== 'review' && words[0] !== '-'
  const allowCommands = Boolean(v.commands || v['allow-commands'])
  if (v['no-tools'] && (allowCommands || sandboxMode !== 'read-only'))
    throw new Error('Use --no-tools on its own for a conversation without workspace access')
  if (!tty && sandboxMode === 'workspace-write' && !v.apply)
    throw new Error('Edits require a terminal for review or explicit --apply')
  if (!tty && allowCommands && !v['allow-commands'])
    throw new Error('Commands require a terminal for review or explicit --allow-commands')
  const schema =
    v['output-schema'] === undefined ? undefined : JSON.parse(readFileSync(v['output-schema'], 'utf8'))
  if (schema !== undefined && (!schema || Array.isArray(schema) || typeof schema !== 'object'))
    throw new Error('Expected a schema object')
  const controller = new AbortController()
  const { signal } = controller
  let rl: Interface | undefined
  const stop = (code: number) => {
    process.exitCode = code
    controller.abort()
    rl?.close()
    process.stdin.destroy()
  }
  const interrupt = () => stop(130)
  const terminate = () => stop(143)
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', terminate)
  function ask(prompt: string) {
    signal.throwIfAborted()
    if (!rl) {
      rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true })
      rl.on('SIGINT', interrupt)
      rl.on('close', () => {
        if (!signal.aborted) controller.abort()
      })
    }
    return rl.question(prompt, { signal })
  }
  const approve = async (request: Approval) => {
    if ((request.type === 'edit' && v.apply) || (request.type === 'command' && v['allow-commands']))
      return true
    if (!tty) return false
    line(
      request.type === 'edit'
        ? `\n${request.kind} ${request.path}\n${request.diff}`
        : `\nRun offline in a disposable copy (includes ignored files)\n$ ${request.command}`,
    )
    return /^y(es)?$/i.test((await ask('Approve once? [y/N] ')).trim())
  }
  const options: ThreadOptions = {
    tools: !v['no-tools'],
    workingDirectory: v.cd,
    model: v.model,
    sandboxMode,
    ephemeral: v.ephemeral,
    approve,
    allowCommands,
    commandTimeoutMs: integer(Number(v['command-timeout'] ?? 30000), 'command timeout'),
    maxSteps: integer(Number(v['max-steps'] ?? 24), 'max steps', 500),
  }
  let thread =
    action === 'resume'
      ? client.resumeThread(id!, options)
      : action === 'fork'
        ? client.forkThread(id!, options)
        : client.startThread(options)
  let prompt = words.join(' ')
  let images = v.image ?? []
  try {
    if (
      prompt === '-' ||
      !process.stdin.isTTY ||
      (exec && !prompt && !images.length && action !== 'review')
    ) {
      let stdin = ''
      for await (const chunk of process.stdin.setEncoding('utf8')) stdin += chunk
      signal.throwIfAborted()
      prompt = prompt && prompt !== '-' ? prompt + (stdin ? '\n<stdin>\n' + stdin + '\n</stdin>' : '') : stdin
    }
    if (action === 'review')
      prompt = reviewPrompt({
        workingDirectory: v.cd,
        focus: prompt,
        uncommitted: v.uncommitted,
        base: v.base,
        commit: v.commit,
      })
    if (chat) line(`Codex TypeScript  ·  ${sandboxMode}  ·  /help for commands`)
    do {
      if (!prompt.trim() && !images.length) {
        if (!chat) throw new Error('Supply a prompt or pipe text to stdin')
        prompt = (await ask('› ')).trim()
        if (!prompt) continue
      }
      if (chat && prompt.startsWith('/')) {
        const [cmd, target] = prompt.split(/\s+/)
        prompt = ''
        if (cmd === '/exit' || cmd === '/quit') break
        if (cmd === '/new') thread = client.startThread(options)
        else if (cmd === '/threads') showThreads()
        else if (cmd === '/status')
          line(
            `${thread.id ?? 'New conversation'} · ${sandboxMode} · ${v.ephemeral ? 'memory' : 'saved locally'}`,
          )
        else if (cmd === '/resume' && v.ephemeral) line('Use /fork ID to continue in memory.')
        else if ((cmd === '/resume' || cmd === '/fork') && target && list().some((t) => t.id === target))
          thread =
            cmd === '/resume' ? client.resumeThread(target, options) : client.forkThread(target, options)
        else line(commands)
        continue
      }
      const input: UserInput[] = images.map((path) => ({ type: 'local_image', path }))
      if (prompt.trim()) input.unshift({ type: 'text', text: prompt })
      const { events } = await thread.runStreamed(images.length ? input : prompt, {
        signal,
        outputSchema: schema,
      })
      images = []
      prompt = ''
      let final = '',
        failed = false
      const display = chat ? terminalMessages() : undefined
      for await (let event of events) {
        if (event.type === 'turn.completed' && v['output-last-message'] !== undefined) {
          try {
            writeFileSync(v['output-last-message'], final, { mode: 0o600 })
          } catch (error) {
            event = {
              type: 'turn.failed',
              error: { message: 'Could not save the final answer: ' + message(error) },
            }
          }
        }
        if (v.json) json(event)
        if (event.type === 'item.started' && event.item.type === 'command_execution' && !v.json)
          line('Requested command · ' + event.item.command)
        if (event.type === 'message.delta') display?.delta(event.item_id, event.delta)
        if (event.type === 'item.completed') {
          const item = event.item
          if (item.type === 'message') {
            final = item.text
            display?.complete(item.id, final)
          } else if (!v.json) {
            if (item.type === 'file_change') line(item.changes.map((c) => `${c.kind} ${c.path}`).join(', '))
            if (item.type === 'command_execution')
              line(`$ ${item.command} [${item.exit_code ?? 'not run'}]\n${item.aggregated_output}`)
            if (item.type === 'tool_call' && (chat || item.status === 'failed'))
              line(item.status === 'failed' ? `${item.tool} · ${item.output}` : item.tool)
          }
        }
        if (event.type === 'turn.failed') {
          failed = true
          display?.interrupt()
          if (!v.json) line(event.error.message)
          if (!chat || signal.aborted) process.exitCode ??= 1
        }
      }
      if (!failed) {
        if (!chat && !v.json) console.log(process.stdout.isTTY ? clean(final) : final)
        if (!v.json && !v.ephemeral && !chat) line('Thread ' + thread.id)
      }
    } while (chat && !signal.aborted)
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    process.removeListener('SIGINT', interrupt)
    process.removeListener('SIGTERM', terminate)
    rl?.close()
  }
}
main().catch((error) => {
  if (error?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    line(message(error).split('. To specify a positional argument')[0]!)
    line('Run with --help for usage.')
  } else line(message(error))
  process.exitCode = 1
})
