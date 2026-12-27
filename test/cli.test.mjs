import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { once } from 'node:events'
import { setup, answer, call } from './fixture.mjs'

test('plain text, stdin, output file, listing, resume and fork across processes', async (t) => {
  const { cli, root, requests } = await setup(t, [answer('first')], [answer('next')], [answer('branch')])
  const first = await cli(['exec', '-', '-o', 'report'], 'hello')
  assert.equal(first.code, 0, first.stderr)
  assert.equal(first.stdout, 'first\n')
  assert.equal(readFileSync(join(root, 'report'), 'utf8'), 'first')
  const info = JSON.parse((await cli(['threads', '--json'])).stdout)
  assert.equal(info.title, 'hello')
  const second = await cli(['exec', 'resume', '--last', 'continue'])
  assert.equal(second.stdout, 'next\n')
  assert.equal(requests[1].body.input[1].content[0].text, 'first')
  const fork = await cli(['fork', info.id, 'branch'], 'context')
  assert.equal(fork.code, 0, fork.stderr)
  assert.match(requests[2].body.input.at(-1).content, /<stdin>\ncontext/)
  assert.equal((await cli(['threads', '--json'])).stdout.trim().split('\n').length, 2)
})
test('scripted writes require explicit selection and JSON stays machine readable', async (t) => {
  const { cli, root, home } = await setup(
    t,
    [call('edit_file', { kind: 'add', path: 'note', before: '', after: 'written' })],
    [answer('ok')],
  )
  const denied = await cli(['exec', '-s', 'workspace-write', 'add it'])
  assert.equal(denied.code, 1)
  assert.match(denied.stderr, /--apply/)
  const run = await cli(['exec', '-s', 'workspace-write', '--apply', '--ephemeral', '--json', 'add it'])
  assert.equal(run.code, 0, run.stderr)
  const events = run.stdout
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
  assert.equal(events.at(-1).type, 'turn.completed')
  assert.equal(events[2].item.type, 'file_change')
  assert.equal(readFileSync(join(root, 'note'), 'utf8'), 'written')
  assert.equal(existsSync(home), false)
})
test('JSON reports success only after writing the final answer', async (t) => {
  const { cli, root } = await setup(t, [answer('kept')], [answer('second')])
  const run = async (file) => {
    const result = await cli(['exec', '--json', '--ephemeral', '-o', file, 'summarize'])
    const events = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.equal(events.filter((event) => ['turn.completed', 'turn.failed'].includes(event.type)).length, 1)
    return { ...result, terminal: events.at(-1) }
  }
  const success = await run('answer')
  assert.equal(success.code, 0)
  assert.equal(success.terminal.type, 'turn.completed')
  assert.equal(readFileSync(join(root, 'answer'), 'utf8'), 'kept')
  const failure = await run('answer/missing')
  assert.equal(failure.code, 1)
  assert.equal(failure.terminal.type, 'turn.failed')
  assert.match(failure.terminal.error.message, /answer\/missing/)
  assert.equal(readFileSync(join(root, 'answer'), 'utf8'), 'kept')
})
test('invalid flags and failure events give useful nonzero exits', async (t) => {
  const { cli } = await setup(t)
  for (const args of [
    ['--apply'],
    ['exec', '--commands', 'run'],
    ['exec', '--max-steps', '0', 'hi'],
    ['review', '-s', 'workspace-write'],
    ['exec', '--unknown'],
    ['threads', '--last'],
    ['resume', '--ephemeral', '--last'],
    ['exec'],
  ]) {
    const result = await cli(args)
    assert.equal(result.code, 1)
    assert.ok(result.stderr.length)
  }
  const failure = await cli(['exec', '--json', 'test'])
  assert.equal(failure.code, 1)
  assert.equal(JSON.parse(failure.stdout.trim().split('\n').at(-1)).type, 'turn.failed')
})
test(
  'termination during a request reports cancellation and releases the lock',
  { skip: process.platform === 'win32', timeout: 25000 },
  async (t) => {
    const { spawnCli, home } = await setup(t, (res) => {
      res
        .writeHead(200, { 'content-type': 'text/event-stream' })
        .write('data: {"type":"response.created"}\n\n')
      child.kill('SIGTERM')
    })
    const child = spawnCli(['exec', '--json', 'interrupt'])
    t.after(() => child.kill('SIGKILL'))
    let stdout = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
    child.stdin.end()
    const [code] = await once(child, 'close')
    assert.equal(code, 143)
    const event = JSON.parse(stdout.trim().split('\n').at(-1))
    assert.equal(event.type, 'turn.failed')
    assert.match(event.error.message, /cancelled/)
    assert.deepEqual(readdirSync(join(home, 'sessions')), [])
  },
)
