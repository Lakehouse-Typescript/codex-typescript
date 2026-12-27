export type SandboxMode = 'read-only' | 'workspace-write'
export type Approval =
  | { type: 'edit'; path: string; kind: 'add' | 'update' | 'delete'; diff: string }
  | { type: 'command'; command: string }

export interface ClientOptions {
  api?: 'chat' | 'responses'
  apiKey?: string
  baseUrl?: string
  model?: string
  stateDirectory?: string
  timeoutMs?: number
}

export interface ThreadOptions {
  workingDirectory?: string
  sandboxMode?: SandboxMode
  model?: string
  instructions?: string
  /** Supply a decision for each proposed change or isolated command. */
  approve?: (request: Approval) => boolean | Promise<boolean>
  allowCommands?: boolean
  tools?: boolean
  commandTimeoutMs?: number
  maxSteps?: number
  ephemeral?: boolean
}

export type UserInput = { type: 'text'; text: string } | { type: 'local_image'; path: string }
export type Input = string | UserInput[]
export interface TurnOptions {
  signal?: AbortSignal
  outputSchema?: Record<string, unknown>
}

export interface Usage {
  input_tokens: number
  output_tokens: number
  cached_input_tokens: number
  cache_write_input_tokens: number
  reasoning_output_tokens: number
}

export type ThreadItem =
  | { id: string; type: 'message'; text: string; phase?: string }
  | { id: string; type: 'tool_call'; tool: string; status: 'completed' | 'failed'; output: string }
  | {
      id: string
      type: 'file_change'
      changes: Array<Pick<Extract<Approval, { type: 'edit' }>, 'path' | 'kind'>>
      status: 'completed' | 'failed'
    }
  | {
      id: string
      type: 'command_execution'
      command: string
      aggregated_output: string
      exit_code?: number
      status: 'in_progress' | 'completed' | 'failed'
    }

export type ThreadEvent =
  | { type: 'thread.started'; thread_id: string }
  | { type: 'turn.started' }
  | { type: 'item.started' | 'item.completed'; item: ThreadItem }
  | { type: 'message.delta'; delta: string; item_id?: string }
  | { type: 'turn.completed'; usage: Usage }
  | { type: 'turn.failed'; error: { message: string } }

export interface Turn {
  items: ThreadItem[]
  finalResponse: string
  usage: Usage
}
export interface StreamedTurn {
  events: AsyncGenerator<ThreadEvent>
}
export interface ThreadInfo {
  api: 'chat' | 'responses'
  id: string
  workingDirectory: string
  model: string
  updatedAt: string
  title: string
}
