import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, statSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Codex } from '../dist/index.js'
import { setup, answer, call, temp } from './fixture.mjs'

const edit = call('edit_file', { kind: 'update', path: 'note', before: 'old', after: 'new' })
const read = call('read_file', { path: 'note', start: 1, count: 2 })

test('streams actual HTTP results, replays tools and reasoning, totals usage', async (t) => {
  const thought = { type: 'reasoning', id: 'r', summary: [], encrypted_content: 'opaque' }
  const { root, start, requests, home } = await setup(t, [thought, read], [answer('café 🌲')])
  writeFileSync(join(root, 'note'), 'a\nb\nc')
  writeFileSync(join(root, 'AGENTS.md'), 'Use spaces.')
  const thread = start({ ephemeral: true })
  assert.equal(thread.id, null)
  const { events } = await thread.runStreamed('question')
  const all = await Array.fromAsync(events)
  assert.equal(all[0].thread_id, thread.id)
  assert.deepEqual(
    all.map((e) => e.type).filter((s) => s !== 'message.delta'),
    ['thread.started', 'turn.started', 'item.completed', 'item.completed', 'turn.completed'],
  )
  assert.equal(
    all
      .filter((e) => e.delta)
      .map((e) => e.delta)
      .join(''),
    'café 🌲',
  )
  assert.deepEqual(all.at(-1).usage, {
    input_tokens: 8,
    output_tokens: 6,
    cached_input_tokens: 2,
    reasoning_output_tokens: 4,
    cache_write_input_tokens: 0,
  })
  assert.equal(requests[0].url, '/v1/responses')
  assert.equal(requests[0].body.store, false)
  assert.match(requests[0].body.instructions, /Use spaces/)
  assert.deepEqual(requests[1].body.input.slice(1), [
    thought,
    read,
    { type: 'function_call_output', call_id: read.call_id, output: '1: a\n2: b' },
  ])
  assert.equal(existsSync(home), false)
})
test('read-only rejects unexpected tools even when a callback is present', async (t) => {
  const { start, requests } = await setup(
    t,
    [edit, call('run_command', { command: 'echo abc' })],
    [answer('done')],
  )
  let reviews = 0
  const result = await start({ approve: () => ++reviews }).run('try')
  assert.equal(reviews, 0)
  assert.deepEqual(
    requests[0].body.tools.map((t) => t.name),
    ['list_files', 'search', 'read_file'],
  )
  assert.deepEqual(
    result.items.slice(0, 2).map((x) => x.status),
    ['failed', 'failed'],
  )
})
for (const approve of [true, false])
  test('edit approval ' + approve, async (t) => {
    const { root, start, requests } = await setup(t, [edit], [answer('done')])
    writeFileSync(join(root, 'note'), 'old')
    let preview
    const result = await start({
      sandboxMode: 'workspace-write',
      approve: async (req) => {
        preview = req
        return approve
      },
    }).run('change')
    assert.match(preview.diff, /-old[\s\S]*\+new/)
    assert.equal(readFileSync(join(root, 'note'), 'utf8'), approve ? 'new' : 'old')
    assert.equal(result.items[0].status, approve ? 'completed' : 'failed')
    assert.match(requests[1].body.input.at(-1).output, approve ? /completed/ : /declined/)
  })
test('resume updates one conversation and fork preserves the source', async (t) => {
  const { root, home, config, start, requests } = await setup(
    t,
    [answer('1')],
    [answer('2')],
    [answer('3')],
    [answer('4')],
  )
  const first = start()
  await first.run('one')
  const client = new Codex(config),
    opts = { workingDirectory: root }
  await client.resumeThread(first.id, opts).run('two')
  const fork = client.forkThread(first.id, opts)
  await fork.run('branch')
  await first.run('three')
  assert.notEqual(first.id, fork.id)
  assert.deepEqual(
    requests[3].body.input.filter((x) => x.role === 'user').map((x) => x.content),
    ['one', 'two', 'three'],
  )
  assert.equal(client.listThreads(root).length, 2)
  assert.equal(client.listThreads(home).length, 0)
  assert.equal(statSync(join(home, 'sessions', first.id + '.json')).mode & 0o777, 0o600)
  await assert.rejects(
    client.resumeThread(first.id, { workingDirectory: home }).run('bad'),
    /different workspace/,
  )
  await assert.rejects(
    new Codex({ ...config, baseUrl: config.baseUrl + '/other' }).resumeThread(first.id, opts).run('bad'),
    /different workspace/,
  )
  await assert.rejects(client.resumeThread('../x', opts).run('bad'), /Invalid thread/)
})
test('locks release on early exit, reject overlaps, and preserve good history', async (t) => {
  const { root, start, home, client } = await setup(t, [answer('ok')], [answer('ok')])
  const first = start()
  await first.run('first')
  const { events } = await first.runStreamed('abandoned')
  await events.next()
  await assert.rejects(first.run('racing'), /already running/)
  await assert.rejects(client.resumeThread(first.id, { workingDirectory: root }).run('racing'), /busy/)
  await events.return()
  await first.run('second')
  assert.deepEqual(readdirSync(join(home, 'sessions')), [first.id + '.json'])
})
test('bounded steps, duplicate ids and malformed arguments', async (t) => {
  const { start, requests } = await setup(
    t,
    [read],
    [edit, edit],
    [{ ...read, arguments: '{' }],
    [answer('ok')],
  )
  await assert.rejects(start({ maxSteps: 1 }).run('test'), /limit/)
  await assert.rejects(start().run('test'), /duplicate/)
  const result = await start().run('test')
  assert.equal(result.items[0].status, 'failed')
  assert.equal(requests.length, 4)
})
test('schema is requested and validated locally, including failed follow-ups', async (t) => {
  const { start, requests } = await setup(t, [answer('{"n":2}')], [answer('{"n":false}')], [answer('ok')])
  const thread = start()
  const options = {
    outputSchema: {
      type: 'object',
      properties: { n: { type: 'integer' } },
      required: ['n'],
      additionalProperties: false,
    },
  }
  assert.equal((await thread.run('count', options)).finalResponse, '{"n":2}')
  assert.deepEqual(requests[0].body.text.format.schema, options.outputSchema)
  await assert.rejects(thread.run('bad', options), /does not match/)
  await thread.run('ok')
  assert.equal(requests[2].body.input.length, 3)
})
test('image input is resolved relative to the project', async (t) => {
  const { start, root, requests } = await setup(t, [answer('ok')])
  writeFileSync(join(root, 'small.png'), Buffer.from([0, 1, 2]))
  await start().run([
    { type: 'local_image', path: 'small.png' },
    { type: 'text', text: 'read' },
  ])
  assert.equal(requests[0].body.input[0].content[0].image_url, 'data:image/png;base64,AAEC')
})
test('interrupted and incomplete streams fail without saving', async (t) => {
  const { start, client, root } = await setup(
    t,
    (res) =>
      res
        .writeHead(200, { 'content-type': 'text/event-stream' })
        .end('data: {"type":"response.created"}\n\n'),
    (res) =>
      res
        .writeHead(200, { 'content-type': 'text/event-stream' })
        .end(
          'data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"length"}}}\n\n',
        ),
    (res) =>
      res
        .writeHead(200, { 'content-type': 'text/event-stream' })
        .write('data: {"type":"response.created"}\n\n'),
  )
  await assert.rejects(start().run('test'), /without a completed/)
  await assert.rejects(start().run('test'), /length/)
  await assert.rejects(start().run('test', { signal: AbortSignal.timeout(100) }), /cancelled/)
  assert.deepEqual(client.listThreads(root), [])
})
test('bad endpoints and invalid input fail before dispatch', async (t) => {
  for (const baseUrl of ['http://example.org', 'https://user:pass@example.org', 'https://example.org/?x=1'])
    assert.throws(() => new Codex({ baseUrl }), /HTTPS/)
  const { start, requests } = await setup(t)
  await assert.rejects(start().run('  '), /prompt/)
  assert.throws(() => start({ maxSteps: 0 }), /integer/)
  assert.throws(() => start({ workingDirectory: join(temp(t), 'missing') }))
  assert.equal(requests.length, 0)
})
