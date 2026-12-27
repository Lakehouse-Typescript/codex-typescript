import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { answer, call, setup } from './fixture.mjs'

test(
  'interactive diff review declines by default and applies a subsequent approval',
  {
    skip: process.platform !== 'linux' || !existsSync('/usr/bin/script'),
    timeout: 10000,
  },
  async (t) => {
    const change = () => call('edit_file', { kind: 'update', path: 'note', before: 'old', after: 'new' })
    const { root, home, config, requests } = await setup(
      t,
      [change()],
      [answer('Declined')],
      [change()],
      [answer('Saved')],
    )
    const path = join(root, 'note')
    writeFileSync(path, 'old')
    const child = spawn('/usr/bin/script', ['-qec', 'exec "$NODE" "$CLI" -s workspace-write', '/dev/null'], {
      cwd: root,
      timeout: 7000,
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
    await send('/help')
    await expect('/resume ID')
    await send('change the note')
    assert.match(await expect('Approve once? [y/N] '), /-old[\s\S]*\+new/)
    child.stdin.write('\n')
    await expect('Declined')
    assert.equal(readFileSync(path, 'utf8'), 'old')
    assert.match(requests[1].body.input.at(-1).output, /declined/)
    await send('try again')
    await expect('Approve once? [y/N] ')
    child.stdin.write('yes\n')
    await expect('Saved')
    assert.equal(readFileSync(path, 'utf8'), 'new')
    await send('/threads')
    await expect('change the note')
    await send('/new')
    await send('/status')
    await expect('New conversation')
    await send('/exit')
    await expect('/exit')
    child.stdin.end()
    for await (const chunk of chunks) buffer += chunk
    assert.equal((await closed)[0], 0)
  },
)
