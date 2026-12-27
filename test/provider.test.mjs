import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { existsSync, writeFileSync, readFileSync } from 'node:fs'
import { Codex } from '../dist/index.js'
import { setup, call, answer, streamEvents } from './fixture.mjs'
import { chat as readChat, responses as readResponses } from '../dist/provider.js'

for (const read of [readChat, readResponses]) {
  test(read.name + ' cancellation during a delta stops before the next provider read', async () => {
    const stop = new AbortController()
    const reason = new Error('stop after delta')
    let reads = 0
    let closed = false
    async function* create() {
      try {
        reads++
        yield read === readChat
          ? { choices: [{ index: 0, delta: { content: 'a' } }] }
          : { type: 'response.output_text.delta', delta: 'a' }
        reads++
      } finally {
        closed = true
      }
    }
    const connection = { chat: { completions: { create } }, responses: { create } }
    const events = read(connection, { model: 'test', input: [], tools: [], signal: stop.signal })
    assert.equal((await events.next()).value.delta, 'a')
    stop.abort(reason)
    await assert.rejects(events.next(), (error) => error === reason)
    assert.equal(reads, 1)
    assert.equal(closed, true)
  })
}

function chat(chunks, reason = 'stop', totals = [{ prompt_tokens: 3, completion_tokens: 1 }]) {
  return (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (chunk) => res.write('data: ' + JSON.stringify({ id: 'turn', ...chunk }) + '\n\n')
    for (const delta of chunks) send({ choices: [{ index: 0, delta, finish_reason: null }] })
    send({ choices: [{ index: 0, delta: {}, finish_reason: reason }] })
    for (const usage of totals) send({ choices: [], usage })
    res.end('data: [DONE]\n\n')
  }
}

function startChat({ config, root }, options) {
  return new Codex({ ...config, api: 'chat' }).startThread({ workingDirectory: root, ...options })
}

test('chat streams fragmented calls and supplies tool outputs with matching ids', async (t) => {
  const { config, root, requests } = await setup(
    t,
    chat(
      [
        {
          tool_calls: [
            {
              index: 0,
              id: 'c1',
              type: 'function',
              function: { name: 'read_file', arguments: '{"path":"note",' },
            },
          ],
        },
        { tool_calls: [{ index: 0, function: { arguments: '"start":1,"count":1}' } }] },
      ],
      'tool_calls',
    ),
    chat([{ content: 'co' }, { content: 'balt' }]),
  )
  writeFileSync(join(root, 'note'), 'cobalt')
  const thread = startChat({ config, root }, { maxSteps: 2 })
  const result = await thread.run('which color?')
  assert.equal(result.finalResponse, 'cobalt')
  assert.equal(result.usage.input_tokens, 6)
  assert.equal(requests[0].url, '/v1/chat/completions')
  assert.equal(requests[1].body.tools, undefined)
  assert.equal(requests[1].body.messages.at(-2).tool_calls[0].id, 'c1')
  assert.deepEqual(requests[1].body.messages.at(-1), {
    role: 'tool',
    tool_call_id: 'c1',
    content: '1: cobalt',
  })
})
test('chat replays the configured executor result with the original call ID', async (t) => {
  const tool = {
    index: 0,
    id: 'cmd',
    type: 'function',
    function: {
      name: 'run_command',
      arguments: JSON.stringify({ command: 'check' }),
    },
  }
  const fixture = await setup(t, chat([{ tool_calls: [tool] }], 'tool_calls'), chat([{ content: 'done' }]))
  const result = { exit_code: 2, aggregated_output: 'two tests failed' }
  const thread = startChat(fixture, {
    allowCommands: true,
    approve: () => true,
    commandExecutor: {
      async execute() {
        return result
      },
    },
  })
  await thread.run('check')
  assert.deepEqual(fixture.requests[1].body.messages.at(-1), {
    role: 'tool',
    tool_call_id: 'cmd',
    content: JSON.stringify(result),
  })
})
test('truncated chat answers cannot complete or run commands', async (t) => {
  const fixture = await setup(t, chat([{ content: 'partial' }], 'length'))
  await assert.rejects(startChat(fixture).run('x'), /length/)
})
test('chat uses one usage total per request and accepts missing counts', async (t) => {
  const totals = { prompt_tokens: 4, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 1 } }
  const fixture = await setup(
    t,
    chat([{ content: 'one' }], 'stop', [totals, totals]),
    chat([{ content: 'two' }], 'stop', [{}]),
  )
  const thread = startChat(fixture)
  const first = await thread.run('count')
  assert.equal(first.usage.input_tokens, 4)
  assert.equal(first.usage.output_tokens, 2)
  assert.equal(first.usage.cached_input_tokens, 1)
  const second = await thread.run('more')
  assert.ok(Object.values(second.usage).every((n) => n === 0))
})
test('chat keeps indexed tool calls in order and rejects conflicting fragments before approval', async (t) => {
  const part = (index, id) => ({
    index,
    id,
    type: 'function',
    function: { name: 'list_files', arguments: '{"directory":".","offset":0}' },
  })
  const fixture = await setup(
    t,
    chat([{ tool_calls: [part(1, 'second'), part(0, 'first')] }], 'tool_calls'),
    chat([{ content: 'done' }]),
    chat(
      [
        {
          tool_calls: [{ index: 0, id: 'left', function: { name: 'run_command', arguments: '{"command":' } }],
        },
        { tool_calls: [{ index: 0, id: 'right', function: { arguments: '"echo hi"}' } }] },
      ],
      'tool_calls',
    ),
  )
  let approvals = 0
  const thread = startChat(fixture, {
    allowCommands: true,
    approve: () => {
      approvals++
      return false
    },
  })
  const result = await thread.run('list')
  assert.deepEqual(
    result.items.slice(0, 2).map((item) => item.id),
    ['first', 'second'],
  )
  await assert.rejects(thread.run('run'), /conflicting/i)
  assert.equal(approvals, 0)
  assert.equal(fixture.requests.length, 3)
})
test('incomplete output and commentary alone cannot commit a turn or trigger edits', async (t) => {
  const edit = call('edit_file', { path: 'new', kind: 'add', before: '', after: 'data' })
  const { root, start, client } = await setup(
    t,
    [edit, { ...answer('partial'), status: 'incomplete' }],
    [{ ...answer('working'), phase: 'commentary' }],
  )
  let approvals = 0
  const thread = start({
    sandboxMode: 'workspace-write',
    approve: () => {
      approvals++
      return true
    },
  })
  await assert.rejects(thread.run('edit'), /incomplete/i)
  await assert.rejects(thread.run('status'), /final message/i)
  assert.equal(approvals, 0)
  assert.equal(existsSync(join(root, 'new')), false)
  assert.deepEqual(client.listThreads(root), [])
})
test('refusal text streams and completes like other messages', async (t) => {
  const output = [{ ...answer(''), content: [{ type: 'refusal', refusal: 'declined' }] }]
  const { start } = await setup(
    t,
    streamEvents(
      { type: 'response.refusal.delta', delta: 'declined' },
      { type: 'response.completed', response: { status: 'completed', output } },
    ),
  )
  const { events } = await start().runStreamed('ask')
  const all = await Array.fromAsync(events)
  assert.equal(all.find((event) => event.type === 'message.delta')?.delta, 'declined')
  assert.equal(all.at(-2).item.text, 'declined')
  assert.equal(all.at(-1).type, 'turn.completed')
})
test('prompt-only mode omits project guidance and tools', async (t) => {
  const { root, start, requests } = await setup(t, [answer('ok')])
  writeFileSync(join(root, 'AGENTS.md'), 'special guidance')
  await start({ tools: false }).run('hello')
  assert.doesNotMatch(requests[0].body.instructions, /special guidance/)
  assert.equal(requests[0].body.tools, undefined)
})
test('request deadline covers a stalled response body', { timeout: 3000 }, async (t) => {
  const { root, config } = await setup(t, (res) =>
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .write('data: {"type":"response.created"}\n\n'),
  )
  await assert.rejects(
    new Codex({ ...config, timeoutMs: 150 }).startThread({ workingDirectory: root }).run('wait'),
    /timed out after 150 ms/i,
  )
})
test('cancellation while reviewing leaves the file alone', async (t) => {
  const { root, start } = await setup(t, [
    call('edit_file', { path: 'new', kind: 'add', before: '', after: 'data' }),
  ])
  const controller = new AbortController()
  const thread = start({
    sandboxMode: 'workspace-write',
    approve: () => {
      controller.abort()
      return true
    },
  })
  await assert.rejects(thread.run('add', { signal: controller.signal }), /cancelled/)
  assert.equal(existsSync(join(root, 'new')), false)
})
test(
  'reviewed change is visible to a subsequent real isolated check',
  { skip: process.platform !== 'linux' || !existsSync('/usr/bin/bwrap') },
  async (t) => {
    const { root, start, requests } = await setup(
      t,
      [call('search', { directory: '.', query: 'a-b', offset: 0 })],
      [call('edit_file', { path: 'sum.cjs', kind: 'update', before: 'a-b', after: 'a+b' })],
      [
        call('run_command', {
          command: `node -e "require('assert').equal(require('./sum.cjs')(2,3),5)" && echo passed`,
        }),
      ],
      [answer('fixed')],
    )
    writeFileSync(join(root, 'sum.cjs'), 'module.exports=(a,b)=>a-b')
    const seen = []
    const { events } = await start({
      allowCommands: true,
      sandboxMode: 'workspace-write',
      approve: (r) => {
        seen.push(r.type)
        return true
      },
    }).runStreamed('fix the sum function')
    const all = await Array.fromAsync(events)
    assert.deepEqual(seen, ['edit', 'command'])
    assert.equal(all.at(-1).type, 'turn.completed')
    assert.equal(all.find((x) => x.type === 'item.started').item.status, 'in_progress')
    assert.equal(
      all.find((x) => x.type === 'item.completed' && x.item.type === 'command_execution').item.exit_code,
      0,
    )
    assert.match(requests.at(-1).body.input.at(-1).output, /passed/)
    assert.equal(readFileSync(join(root, 'sum.cjs'), 'utf8'), 'module.exports=(a,b)=>a+b')
  },
)
test('resume keeps the selected chat protocol and model', async (t) => {
  const { config, root, requests } = await setup(t, chat([{ content: 'a' }]), chat([{ content: 'b' }]))
  const first = new Codex({ ...config, api: 'chat' }).startThread({ workingDirectory: root })
  await first.run('initial')
  const second = new Codex({ ...config, model: undefined }).resumeThread(first.id, {
    workingDirectory: root,
  })
  await second.run('follow up')
  assert.equal(requests[1].url, '/v1/chat/completions')
  assert.equal(requests[1].body.model, 'fixture')
  assert.equal(requests[1].body.messages.at(-2).content, 'a')
})
