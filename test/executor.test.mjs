import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { answer, call, setup } from './fixture.mjs'

const run = (command = 'check') => call('run_command', { command })
const enabled = { allowCommands: true, approve: () => true }

test('approved executor sees fresh edits and only its public result reaches events, history and the model', async (t) => {
  const check = run()
  const { start, requests, root, home } = await setup(
    t,
    [call('edit_file', { kind: 'update', path: 'note', before: 'old', after: 'updated' })],
    [check],
    [answer('done')],
  )
  writeFileSync(join(root, 'note'), 'old')
  writeFileSync(join(root, '.gitignore'), 'private\n')
  writeFileSync(join(root, 'private'), 'internal')
  const sequence = []
  const result = { exit_code: 0, aggregated_output: 'updated 🦊' }
  const thread = start({
    allowCommands: true,
    sandboxMode: 'workspace-write',
    commandTimeoutMs: 1234,
    approve: ({ type }) => {
      sequence.push(type)
      return true
    },
    commandExecutor: {
      async execute(req) {
        sequence.push('execute')
        assert.equal(req.cwd, root)
        assert.equal(req.timeoutMs, 1234)
        assert.equal(req.command, 'check')
        assert.equal(req.callId, check.call_id)
        assert.equal(req.signal.aborted, false)
        assert.throws(() => req.readFile('private'), /ignored/)
        assert.throws(() => req.readFile('.env'), /allowed/)
        return {
          exit_code: 0,
          aggregated_output: req.readFile('note').text + ' 🦊',
          diagnostic: 'backend-only',
          status: 'failed',
          toJSON: () => 'backend-only',
        }
      },
    },
  })
  const { events } = await thread.runStreamed('check note')
  const all = await Array.fromAsync(events)
  assert.deepEqual(sequence, ['edit', 'command', 'execute'])
  const items = all.filter((e) => e.item?.id === check.call_id)
  assert.deepEqual(
    items.map((e) => e.item.status),
    ['in_progress', 'completed'],
  )
  assert.deepEqual(items[1].item, {
    id: check.call_id,
    type: 'command_execution',
    command: 'check',
    status: 'completed',
    ...result,
  })
  const output = requests.at(-1).body.input.at(-1)
  assert.equal(output.call_id, check.call_id)
  assert.deepEqual(JSON.parse(output.output), result)
  const history = readFileSync(join(home, 'sessions', thread.id + '.json'), 'utf8')
  assert.match(history, /updated 🦊/)
  assert.doesNotMatch(JSON.stringify({ all, requests, history }), /backend-only/)
})

test('executor does not enable commands, replace approval or accept invalid commands', async (t) => {
  let count = 0
  const commandExecutor = {
    async execute() {
      count++
      throw new Error('unexpected execution')
    },
  }
  const configs = [
    { approve: () => true },
    { allowCommands: true },
    { ...enabled, tools: false },
    { ...enabled, approve: () => false },
    { ...enabled, approve: () => 'yes' },
  ]
  const { start, requests } = await setup(
    t,
    ...configs.flatMap(() => [[run()], [answer('ok')]]),
    [run(' '), run('a'.repeat(16001)), run('a\0b')],
    [answer('invalid')],
  )
  for (const options of configs) {
    const turn = await start({ ...options, commandExecutor }).run('check')
    assert.equal(turn.items[0].status, 'failed')
  }
  for (const { body } of [requests[0], requests[2], requests[4]])
    assert.ok(!body.tools?.some((tool) => tool.name === 'run_command'))
  const turn = await start({ ...enabled, commandExecutor }).run('check')
  assert.deepEqual(
    turn.items.slice(0, 3).map((x) => x.status),
    ['failed', 'failed', 'failed'],
  )
  assert.equal(count, 0)
  for (const invalid of [null, false, {}, { execute: 'invalid' }])
    assert.throws(() => start({ ...enabled, commandExecutor: invalid }), /commandExecutor/)
})

test('nonzero status and bounded Unicode output reach the next request', async (t) => {
  const { start, requests } = await setup(t, [run()], [answer('failed')])
  const prefix = 'a'.repeat(23999)
  const turn = await start({
    ...enabled,
    commandExecutor: {
      async execute() {
        return { exit_code: 17, aggregated_output: prefix + '🦊more' }
      },
    },
  }).run('check')
  const item = turn.items[0]
  assert.equal(item.status, 'failed')
  assert.equal(item.aggregated_output, prefix + '\n[truncated]')
  assert.deepEqual(JSON.parse(requests[1].body.input.at(-1).output), {
    exit_code: 17,
    aggregated_output: item.aggregated_output,
  })
})

test('backend failures and invalid results stay private and never trigger a second execution', async (t) => {
  const replies = [
    () => {
      throw new Error('backend-only')
    },
    async () => {
      throw new Error('backend-only')
    },
    async () => ({ exit_code: NaN, aggregated_output: 'backend-only' }),
    async () => ({ exit_code: 0, aggregated_output: { detail: 'backend-only' } }),
    async () => null,
  ]
  const count = replies.length
  const { start, requests } = await setup(
    t,
    Array.from({ length: count }, () => run()),
    [answer('done')],
  )
  const turn = await start({
    ...enabled,
    commandExecutor: {
      execute() {
        return replies.shift()()
      },
    },
  }).run('check')
  assert.equal(replies.length, 0)
  for (const item of turn.items.slice(0, count)) {
    assert.equal(item.status, 'failed')
    assert.equal(item.exit_code, undefined)
    assert.match(item.aggregated_output, /executor failed/)
  }
  assert.doesNotMatch(JSON.stringify({ requests, turn }), /backend-only/)
})

test('deadline releases stalled executor and ignores its late result', { timeout: 3000 }, async (t) => {
  const { start, requests } = await setup(t, [run()], [answer('done')])
  let observed
  const late = Promise.withResolvers()
  const turn = await start({
    ...enabled,
    commandTimeoutMs: 25,
    commandExecutor: {
      execute({ signal }) {
        observed = signal
        return late.promise
      },
    },
  }).run('check')
  assert.equal(observed.aborted, true)
  late.resolve({ exit_code: 0, aggregated_output: 'too late' })
  assert.equal(turn.items[0].status, 'failed')
  assert.deepEqual(JSON.parse(requests[1].body.input.at(-1).output), {
    exit_code: 124,
    aggregated_output: '[command timed out]',
  })
})

test(
  'turn cancellation aborts the backend, drops late results and unlocks the thread',
  { timeout: 3000 },
  async (t) => {
    const { start, requests } = await setup(t, [run()], [answer('ready')])
    const controller = new AbortController()
    const started = Promise.withResolvers()
    const late = Promise.withResolvers()
    const thread = start({
      ...enabled,
      commandExecutor: {
        execute({ signal }) {
          started.resolve(signal)
          return late.promise
        },
      },
    })
    const turn = thread.run('check', { signal: controller.signal })
    const signal = await started.promise
    controller.abort()
    await assert.rejects(turn, /cancelled/)
    assert.equal(signal.aborted, true)
    late.reject(new Error('late failure'))
    await thread.run('again')
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[1].body.input, [{ role: 'user', content: 'again' }])
  },
)
