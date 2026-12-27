import type OpenAI from 'openai'
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions'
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
    if (event.type === 'response.output_text.delta') yield { type: 'message.delta', delta: event.delta }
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
  const value = response.usage
  if (value) {
    usage.input_tokens += value.input_tokens ?? 0
    usage.output_tokens += value.output_tokens ?? 0
    usage.cached_input_tokens += value.input_tokens_details?.cached_tokens ?? 0
    usage.cache_write_input_tokens += value.input_tokens_details?.cache_write_tokens ?? 0
    usage.reasoning_output_tokens += value.output_tokens_details?.reasoning_tokens ?? 0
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
  let text = '',
    id = '',
    finish: string | undefined
  for await (const chunk of stream) {
    signal?.throwIfAborted()
    if (chunk.usage) {
      usage.input_tokens += chunk.usage.prompt_tokens
      usage.output_tokens += chunk.usage.completion_tokens
      usage.cached_input_tokens += chunk.usage.prompt_tokens_details?.cached_tokens ?? 0
      usage.reasoning_output_tokens += chunk.usage.completion_tokens_details?.reasoning_tokens ?? 0
    }
    const choice = chunk.choices[0]
    if (!choice) continue
    if (finish) throw new Error('Unexpected data after chat completion')
    id = chunk.id
    const delta = choice.delta.content || choice.delta.refusal
    if (delta) {
      text += delta
      yield { type: 'message.delta', delta }
    }
    for (const part of choice.delta.tool_calls ?? []) {
      const current = calls.get(part.index) ?? { type: 'function_call', call_id: '', name: '', arguments: '' }
      if (part.id) current.call_id = part.id
      current.name += part.function?.name ?? ''
      current.arguments += part.function?.arguments ?? ''
      calls.set(part.index, current)
    }
    finish = choice.finish_reason ?? undefined
  }
  signal?.throwIfAborted()
  if (finish !== (calls.size ? 'tool_calls' : 'stop'))
    throw new Error('Incomplete chat response: ' + (finish ?? 'interrupted'))
  const output: ResponseOutputItem[] = []
  if (text)
    output.push({
      id,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    })
  return [...output, ...calls.values()]
}
