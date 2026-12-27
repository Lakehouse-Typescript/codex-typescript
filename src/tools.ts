import { addAbortListener } from 'node:events'
import type { FunctionTool, ResponseFunctionToolCall } from 'openai/resources/responses/responses'
import { runCommand, runWithExecutor } from './command.js'
import type { Approval, ThreadEvent, ThreadItem, ThreadOptions } from './types.js'
import { bounded, message } from './util.js'
import type { Workspace } from './workspace.js'

const string = { type: 'string' }
const number = { type: 'integer' }
function tool(name: string, description: string, properties: Record<string, unknown>): FunctionTool {
  return {
    type: 'function',
    name,
    description,
    strict: true,
    parameters: {
      type: 'object',
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    },
  }
}

export function definitions(options: ThreadOptions) {
  if (options.tools === false) return []
  const tools = [
    tool(
      'list_files',
      'List files recursively. Start at directory "." and offset 0. Continue at nextOffset or narrow the directory when the scan budget is reached.',
      { directory: string, offset: number },
    ),
    tool(
      'search',
      'Find literal text. Start at directory "." and offset 0. Continue at nextOffset or narrow the directory when the scan budget is reached.',
      {
        query: string,
        directory: string,
        offset: number,
      },
    ),
    tool('read_file', 'Read numbered lines, starting at 1. Request up to 500 lines at once.', {
      path: string,
      start: number,
      count: number,
    }),
  ]
  if (options.sandboxMode === 'workspace-write' && options.approve)
    tools.push(
      tool(
        'edit_file',
        'Propose one exact change. For update, before must be unique. For add, supply empty before and complete after. For delete, supply complete before and empty after.',
        {
          path: string,
          kind: { type: 'string', enum: ['add', 'update', 'delete'] },
          before: string,
          after: string,
        },
      ),
    )
  if (options.allowCommands && options.approve)
    tools.push(
      tool(
        'run_command',
        options.commandExecutor
          ? 'Run a reviewed shell command with the configured executor. Available files and persistence depend on the executor.'
          : 'Run a reviewed shell command in a fresh offline copy of the project. Generated files disappear after this call.',
        { command: string },
      ),
    )
  return tools
}

export async function* invoke(
  workspace: Workspace,
  options: ThreadOptions,
  call: ResponseFunctionToolCall,
  signal?: AbortSignal,
): AsyncGenerator<ThreadEvent, { item: ThreadItem; output: string }> {
  const { name, call_id: id } = call
  let command: string | undefined
  const result = (output: string, failed = false): { item: ThreadItem; output: string } => ({
    output,
    item: { id, type: 'tool_call', tool: name, status: failed ? 'failed' : 'completed', output },
  })
  async function review(request: Approval) {
    const decision = options.approve?.(request)
    const cancelled = Promise.withResolvers<never>()
    const listener = signal && addAbortListener(signal, () => cancelled.reject(signal.reason))
    try {
      const approved = await (signal ? Promise.race([decision, cancelled.promise]) : decision)
      signal?.throwIfAborted()
      if (approved !== true)
        throw new Error(
          'Request declined. Respect this decision and continue with the available information.',
        )
    } finally {
      listener?.[Symbol.dispose]()
    }
  }
  try {
    signal?.throwIfAborted()
    if (!definitions(options).some((t) => t.name === name)) throw new Error('Tool is disabled or unknown')
    const args: unknown = JSON.parse(call.arguments)
    if (!args || typeof args !== 'object' || Array.isArray(args))
      throw new Error('Expected an argument object')
    const get = (key: string) =>
      Object.hasOwn(args, key) ? (args as Record<string, unknown>)[key] : undefined
    function str(key: string) {
      const value = get(key)
      if (typeof value !== 'string') throw new Error(`Expected string ${key}`)
      return value
    }
    function num(key: string) {
      const value = get(key)
      if (typeof value !== 'number') throw new Error(`Expected number ${key}`)
      return value
    }
    switch (name) {
      case 'list_files':
        return result(workspace.list(undefined, num('offset'), str('directory')))
      case 'search':
        return result(workspace.list(str('query'), num('offset'), str('directory')))
      case 'read_file':
        return result(workspace.read(str('path'), num('start'), num('count')))
      case 'edit_file': {
        const path = str('path'),
          kind = str('kind')
        if (kind !== 'add' && kind !== 'delete' && kind !== 'update') throw new Error('Unknown edit kind')
        const change = workspace.prepare(path, kind, str('before'), str('after'))
        await review(change.request)
        signal?.throwIfAborted()
        change.apply()
        return {
          item: { id, type: 'file_change', changes: [{ kind, path }], status: 'completed' },
          output: JSON.stringify({ kind, path, status: 'completed' }),
        }
      }
      case 'run_command': {
        command = str('command')
        yield {
          type: 'item.started',
          item: { id, type: 'command_execution', command, aggregated_output: '', status: 'in_progress' },
        }
        signal?.throwIfAborted()
        await review({ type: 'command', command })
        const timeoutMs = options.commandTimeoutMs ?? 30000
        const exec =
          options.commandExecutor === undefined
            ? await runCommand(workspace.root, command, timeoutMs, signal)
            : await runWithExecutor(
                options.commandExecutor,
                {
                  callId: id,
                  command,
                  cwd: workspace.root,
                  timeoutMs,
                  readFile: (path) => workspace.readFile(path),
                },
                signal,
              )
        return {
          item: {
            id,
            type: 'command_execution',
            command,
            status: exec.exit_code === 0 ? 'completed' : 'failed',
            ...exec,
          },
          output: JSON.stringify(exec),
        }
      }
      default:
        throw new Error('Unknown tool')
    }
  } catch (error) {
    signal?.throwIfAborted()
    const output = 'Error: ' + bounded(message(error), 1000)
    if (command !== undefined)
      return {
        output,
        item: { id, type: 'command_execution', command, status: 'failed', aggregated_output: output },
      }
    return result(output, true)
  }
}
