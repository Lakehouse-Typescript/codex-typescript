import type OpenAI from 'openai'
import type { ChatCompletionChunk, ChatCompletionMessageParam } from 'openai/resources/chat/completions'
import type {
  Response,
  ResponseInput,
  ResponseFunctionToolCall,
  ResponseOutputItem,
  FunctionTool,
} from 'openai/resources/responses/responses'
import type { ThreadEvent, TurnOptions, Usage } from './types.js'

interface Request extends TurnOptions {
  model: string
  input: ResponseInput
  instructions: string
  tools: FunctionTool[]
  usage: Usage
}

function tokens(value?: number | null) {
  return value && Number.isSafeInteger(value) && value > 0 ? value : 0
}

export async function* responses(
  connection: OpenAI,
  { model, input, instructions, tools, signal, outputSchema, usage }: Request,
): AsyncGenerator<ThreadEvent, ResponseOutputItem[]> {
  const stream = await connection.responses.create(
    {
      model,
      input,
      instructions,
      store: false,
      stream: true,
      include: ['reasoning.encrypted_content'],
      ...(tools.length ? { tools, parallel_tool_calls: false } : {}),
      ...(outputSchema
        ? { text: { format: { type: 'json_schema', name: 'result', schema: outputSchema, strict: true } } }
        : {}),
    },
    { signal },
  )
  let response: Response | undefined
  for await (const event of stream) {
    signal?.throwIfAborted()
    if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
      yield { type: 'message.delta', delta: event.delta, item_id: event.item_id }
      signal?.throwIfAborted()
    }
    if (event.type === 'response.completed') {
      response = event.response
      break
    }
    if (event.type === 'response.failed') throw new Error(event.response.error?.message ?? 'Response failed')
    if (event.type === 'response.incomplete')
      throw new Error('Incomplete response: ' + (event.response.incomplete_details?.reason ?? 'unknown'))
    if (event.type === 'error') throw new Error(event.message)
  }
  signal?.throwIfAborted()
  if (!response || response.status !== 'completed')
    throw new Error('Stream ended without a completed response')
  if (!Array.isArray(response.output)) throw new Error('Expected a response output array')
  for (const item of response.output) {
    if ('status' in item && item.status != null && item.status !== 'completed')
      throw new Error('Incomplete response item: ' + item.type)
  }
  const value = response.usage
  if (value) {
    usage.input_tokens += tokens(value.input_tokens)
    usage.output_tokens += tokens(value.output_tokens)
    usage.cached_input_tokens += tokens(value.input_tokens_details?.cached_tokens)
    usage.cache_write_input_tokens += tokens(value.input_tokens_details?.cache_write_tokens)
    usage.reasoning_output_tokens += tokens(value.output_tokens_details?.reasoning_tokens)
  }
  return response.output
}

function messages(input: ResponseInput, instructions: string) {
  const result: ChatCompletionMessageParam[] = [{ role: 'system', content: instructions }]
  for (const item of input) {
    if (item.type === 'function_call') {
      let previous = result.at(-1)
      if (previous?.role !== 'assistant') {
        previous = { role: 'assistant', content: null }
        result.push(previous)
      }
      previous.tool_calls ??= []
      previous.tool_calls.push({
        type: 'function',
        id: item.call_id,
        function: { name: item.name, arguments: item.arguments },
      })
    } else if (item.type === 'function_call_output' && item.call_id && typeof item.output === 'string') {
      result.push({ role: 'tool', tool_call_id: item.call_id, content: item.output })
    } else if ('role' in item && item.role === 'user') {
      const content = item.content
      if (typeof content === 'string') result.push({ role: 'user', content })
      else
        result.push({
          role: 'user',
          content: content.map((part) => {
            if (part.type === 'input_text') return { type: 'text', text: part.text }
            if (part.type === 'input_image' && part.image_url)
              return { type: 'image_url', image_url: { url: part.image_url } }
            throw new Error('Unsupported chat input')
          }),
        })
    } else if ('role' in item && item.role === 'assistant') {
      const content =
        typeof item.content === 'string'
          ? item.content
          : item.content
              .map((part) =>
                part.type === 'output_text' ? part.text : part.type === 'refusal' ? part.refusal : '',
              )
              .join('')
      result.push({ role: 'assistant', content })
    } else if (item.type !== 'reasoning') throw new Error('Unsupported chat history item')
  }
  return result
}

export async function* chat(
  connection: OpenAI,
  { model, input, instructions, tools, outputSchema, signal, usage }: Request,
): AsyncGenerator<ThreadEvent, ResponseOutputItem[]> {
  const stream = await connection.chat.completions.create(
    {
      model,
      messages: messages(input, instructions),
      stream: true,
      stream_options: { include_usage: true },
      ...(tools.length
        ? {
            parallel_tool_calls: false,
            tools: tools.map(({ name, parameters, description }) => ({
              type: 'function' as const,
              function: {
                name,
                description: description ?? undefined,
                parameters: parameters ?? {},
                strict: true,
              },
            })),
          }
        : {}),
      ...(outputSchema
        ? {
            response_format: {
              type: 'json_schema',
              json_schema: { name: 'result', schema: outputSchema, strict: true },
            },
          }
        : {}),
    },
    { signal },
  )
  const calls = new Map<number, ResponseFunctionToolCall>()
  let totals: ChatCompletionChunk['usage']
  let text = '',
    id = '',
    finish: string | undefined
  for await (const chunk of stream) {
    signal?.throwIfAborted()
    if (chunk.usage) totals = chunk.usage
    const choice = chunk.choices?.[0]
    if (!choice) continue
    if (chunk.choices.length > 1 || (choice.index != null && choice.index !== 0))
      throw new Error('Expected one chat completion choice')
    if (finish) throw new Error('Unexpected data after chat completion')
    id = chunk.id || id
    const delta = choice.delta.content || choice.delta.refusal
    if (delta) {
      text += delta
      yield { type: 'message.delta', delta, item_id: id || undefined }
      signal?.throwIfAborted()
    }
    const fragments = choice.delta.tool_calls ?? []
    for (const part of fragments) {
      const index = part.index ?? (fragments.length === 1 ? 0 : -1)
      if (!Number.isSafeInteger(index) || index < 0 || (part.type && part.type !== 'function'))
        throw new Error('Invalid chat tool call fragment')
      const current = calls.get(index) ?? { type: 'function_call', call_id: '', name: '', arguments: '' }
      if (part.id && current.call_id && current.call_id !== part.id)
        throw new Error('Conflicting chat tool call IDs')
      if (part.id) current.call_id = part.id
      current.name += part.function?.name ?? ''
      current.arguments += part.function?.arguments ?? ''
      calls.set(index, current)
    }
    finish = choice.finish_reason ?? undefined
  }
  signal?.throwIfAborted()
  if (finish !== (calls.size ? 'tool_calls' : 'stop'))
    throw new Error('Incomplete chat response: ' + (finish ?? 'interrupted'))
  usage.input_tokens += tokens(totals?.prompt_tokens)
  usage.output_tokens += tokens(totals?.completion_tokens)
  usage.cached_input_tokens += tokens(totals?.prompt_tokens_details?.cached_tokens)
  usage.reasoning_output_tokens += tokens(totals?.completion_tokens_details?.reasoning_tokens)
  const output: ResponseOutputItem[] = []
  if (text)
    output.push({
      id,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    })
  for (const [, call] of [...calls].sort(([a], [b]) => a - b)) output.push(call)
  return output
}
