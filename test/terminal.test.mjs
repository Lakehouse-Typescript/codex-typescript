import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { answer, call, setup, streamEvents } from './fixture.mjs'

const terminalOptions = {
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/script'),
  timeout: 25000,
}

function terminal(t, { root, home, config }, args) {
  const child = spawn('/usr/bin/script', ['-qec', `exec "$NODE" "$CLI" ${args}`, '/dev/null'], {
    cwd: root,
    timeout: 20000,
    env: {
      PATH: process.env.PATH,
      SHELL: '/bin/sh',
      NODE: process.execPath,
      CLI: fileURLToPath(new URL('../dist/cli.js', import.meta.url)),
      OPENAI_MODEL: 'fixture',
      OPENAI_BASE_URL: config.baseUrl,
      CODEX_TYPESCRIPT_HOME: home,
    },
  })
  t.after(() => child.kill())
  const closed = once(child, 'close')
  const chunks = child.stdout.setEncoding('utf8')[Symbol.asyncIterator]()
  let buffer = ''
  async function expect(marker) {
    while (!buffer.includes(marker)) {
      const { value, done } = await chunks.next()
      assert.ok(!done, `Expected ${marker}, received ${buffer}`)
      buffer += value
    }
    const end = buffer.indexOf(marker) + marker.length
    const received = buffer.slice(0, end)
    buffer = buffer.slice(end)
    return received
  }
  async function send(prompt) {
    await expect('› ')
    child.stdin.write(prompt + '\n')
  }
  async function exitCode() {
    child.stdin.end()
    for await (const chunk of chunks) buffer += chunk
    return (await closed)[0]
  }
  return { input: child.stdin, expect, send, exitCode }
}

test('interactive review, command decisions and streamed messages', terminalOptions, async (t) => {
  const change = () => call('edit_file', { kind: 'update', path: 'note', before: 'old', after: 'new' })
  const partial = answer('Complete answer')
  const { root, home, config, requests } = await setup(
    t,
    [change()],
    [answer('Declined')],
    [change()],
    [answer('Saved')],
    [{ ...answer('Checking'), phase: 'commentary' }, answer('All done')],
    [call('run_command', { command: 'echo reviewed' })],
    [answer('Skipped')],
    streamEvents(
      { type: 'response.output_text.delta', item_id: partial.id, delta: 'Complete' },
      { type: 'response.completed', response: { status: 'completed', output: [partial] } },
    ),
  )
  const path = join(root, 'note')
  writeFileSync(path, 'old')
  const { input, expect, send, exitCode } = terminal(
    t,
    { root, home, config },
    '-s workspace-write --commands',
  )
  await send('/help')
  await expect('/resume ID')
  await send('change the note')
  assert.match(await expect('Approve once? [y/N] '), /-old[\s\S]*\+new/)
  input.write('\n')
  await expect('Declined')
  assert.equal(readFileSync(path, 'utf8'), 'old')
  assert.match(requests[1].body.input.at(-1).output, /declined/)
  await send('try again')
  await expect('Approve once? [y/N] ')
  input.write('yes\n')
  await expect('Saved')
  assert.equal(readFileSync(path, 'utf8'), 'new')
  await send('summarize')
  const summary = await expect('› ')
  assert.match(summary, /Checking\r?\nAll done/)
  assert.equal(summary.split('All done').length, 2)
  input.write('check the result\n')
  await expect('Approve once? [y/N] ')
  input.write('n\n')
  const declined = await expect('Skipped')
  assert.match(declined, /declined/)
  assert.doesNotMatch(declined, /undefined/)
  await send('report')
  assert.doesNotMatch(await expect('Complete answer'), /CompleteComplete/)
  await send('/threads')
  await expect('change the note')
  await send('/new')
  await send('/status')
  await expect('New conversation')
  await send('/exit')
  await expect('/exit')
  assert.equal(await exitCode(), 0)
})

for (const [label, key, code] of [
  ['Ctrl-C', '\x03', 130],
  ['Ctrl-D', '\x04', 1],
]) {
  test(label + ' cancels a pending edit with a nonzero exit', terminalOptions, async (t) => {
    const fixture = await setup(t, [
      call('edit_file', { path: 'note', kind: 'add', before: '', after: 'new' }),
    ])
    const { input, expect, exitCode } = terminal(t, fixture, 'exec -s workspace-write create')
    await expect('Approve once? [y/N] ')
    input.write(key)
    await expect('Turn cancelled')
    assert.equal(await exitCode(), code)
    assert.equal(existsSync(join(fixture.root, 'note')), false)
    assert.deepEqual(readdirSync(join(fixture.home, 'sessions')), [])
  })
}
