import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { existsSync, writeFileSync, readFileSync } from 'node:fs'
import { Codex } from '../dist/index.js'
import { setup, call, answer } from './fixture.mjs'

function chat(chunks, reason = 'stop') {
  return (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (chunk) => res.write('data: ' + JSON.stringify({ id: 'turn', ...chunk }) + '\n\n')
    for (const delta of chunks) send({ choices: [{ index: 0, delta, finish_reason: null }] })
    send({ choices: [{ index: 0, delta: {}, finish_reason: reason }] })
    send({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } })
    res.end('data: [DONE]\n\n')
  }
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
  const thread = new Codex({ ...config, api: 'chat' }).startThread({ workingDirectory: root })
  const result = await thread.run('which color?')
  assert.equal(result.finalResponse, 'cobalt')
  assert.equal(result.usage.input_tokens, 6)
  assert.equal(requests[0].url, '/v1/chat/completions')
  assert.equal(requests[1].body.messages.at(-2).tool_calls[0].id, 'c1')
  assert.deepEqual(requests[1].body.messages.at(-1), {
    role: 'tool',
    tool_call_id: 'c1',
    content: '1: cobalt',
  })
})
test('truncated chat answers cannot complete or run commands', async (t) => {
  const { config, root } = await setup(t, chat([{ content: 'partial' }], 'length'))
  await assert.rejects(
    new Codex({ ...config, api: 'chat' }).startThread({ workingDirectory: root }).run('x'),
    /length/,
  )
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
    /timeout|timed out|aborted/i,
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
