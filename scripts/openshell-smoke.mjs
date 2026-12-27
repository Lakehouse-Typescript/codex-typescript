// Optional integration check. Install openshell-typescript in this checkout
// and run on a Linux host that can start an OpenShell sandbox.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createOpenShellExecutor } from 'openshell-typescript'
import { answer, call, setup } from '../test/fixture.mjs'

test('OpenShell runs the selected file before and after an approved fix', async (t) => {
  const path = 'src/check.sh'
  const command = 'test ! -e omitted && test ! -e generated && touch generated && ./src/check.sh'
  const before = call('run_command', { command })
  const edit = call('edit_file', { path, kind: 'update', before: 'exit 7', after: 'exit 0' })
  const after = call('run_command', { command })
  const { root, start, requests } = await setup(t, [before], [edit], [after], [answer('done')])
  const marker = randomUUID()
  const privateValue = randomUUID()
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, path), '#!/bin/sh\nprintf %s ' + marker + '\nexit 7\n', { mode: 0o700 })
  writeFileSync(join(root, 'omitted'), privateValue)
  const turn = await start({
    sandboxMode: 'workspace-write',
    allowCommands: true,
    approve: (req) => (req.type === 'command' ? req.command === command : req.path === path),
    commandExecutor: createOpenShellExecutor({ files: [path] }),
  }).run('run, fix and recheck')
  for (const [index, check, code] of [
    [0, before, 7],
    [2, after, 0],
  ]) {
    assert.equal(turn.items[index].exit_code, code, turn.items[index].aggregated_output)
    const reply = requests[index + 1].body.input.at(-1)
    assert.equal(reply.call_id, check.call_id)
    assert.deepEqual(JSON.parse(reply.output), { exit_code: code, aggregated_output: marker })
  }
  assert.ok(!JSON.stringify(requests).includes(privateValue))
  assert.equal(existsSync(join(root, 'generated')), false)
  assert.match(readFileSync(join(root, path), 'utf8'), /exit 0/)
})
