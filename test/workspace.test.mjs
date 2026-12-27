import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync, statSync, symlinkSync, linkSync, existsSync } from 'node:fs'
import { Workspace } from '../dist/workspace.js'
import { runCommand } from '../dist/command.js'
import { temp } from './fixture.mjs'

test('list, literal search and numbered reads respect nested rules and path boundaries', (t) => {
  const root = temp(t),
    ws = new Workspace(root)
  for (const name of ['.codex', '.codex-typescript']) {
    mkdirSync(join(root, name))
    writeFileSync(join(root, name, 'session.json'), 'text[private]')
    assert.throws(() => ws.read(name + '/session.json', 1, 1))
  }
  mkdirSync(join(root, 'src'))
  for (const [path, value] of Object.entries({
    '.gitignore': '*.log\n',
    'src/.gitignore': 'generated\n',
    'src/dev.log': 'text',
    'src/generated': 'text',
    'src/f.ts': 'x\ntext[a]\ny',
    'src/.env.local': 'text',
    file: 'text[b]',
  }))
    writeFileSync(join(root, path), value)
  assert.deepEqual(JSON.parse(ws.list(undefined, 0, 'src')).results, ['src/.gitignore', 'src/f.ts'])
  assert.deepEqual(JSON.parse(ws.list('text[')).results, ['file:1: text[b]', 'src/f.ts:2: text[a]'])
  assert.equal(ws.read('src/f.ts', 2, 2), '2: text[a]\n3: y')
  for (const path of [
    '../file',
    'src/../file',
    '/tmp/file',
    'file\\x',
    'src/dev.log',
    'src/generated',
    'src/.env.local',
    './file',
    'src//f.ts',
  ])
    assert.throws(() => ws.read(path, 1, 2))
  assert.throws(() => ws.read('file', 0, 5))
  assert.throws(() => ws.read('file', 1, 501))
})
test('search returns successive pages', (t) => {
  const root = temp(t),
    ws = new Workspace(root)
  writeFileSync(join(root, 'lines'), 'line\n'.repeat(111))
  const one = JSON.parse(ws.list('line'))
  assert.equal(one.results.length, 100)
  const two = JSON.parse(ws.list('line', one.nextOffset))
  assert.equal(two.results[0], 'lines:101: line')
  assert.equal(two.results.length, 11)
  assert.equal(two.nextOffset, null)
})
test('search distinguishes a full final page from an available next page', (t) => {
  const root = temp(t)
  const ws = new Workspace(root)
  writeFileSync(join(root, 'many'), 'x\n'.repeat(50200))
  const first = JSON.parse(ws.list('x', 50000))
  assert.equal(first.nextOffset, 50100)
  assert.equal(first.complete, false)
  const last = JSON.parse(ws.list('x', first.nextOffset))
  assert.equal(last.results.length, 100)
  assert.equal(last.results.at(-1), 'many:50200: x')
  assert.equal(last.nextOffset, null)
  assert.equal(last.complete, true)
  for (const offset of [-1, 0.5, NaN, Infinity]) assert.throws(() => ws.list('x', offset), /offset/)
})
test('nested ignore exceptions apply to visible directories and keep ancestor rules active', (t) => {
  const root = temp(t)
  const ws = new Workspace(root)
  mkdirSync(join(root, 'src/logs'), { recursive: true })
  mkdirSync(join(root, 'src/private'))
  writeFileSync(join(root, '.gitignore'), '*.log\nlogs/\nprivate/\n')
  writeFileSync(join(root, 'src/.gitignore'), '!keep.log\n!logs/\n!private/hidden\n!.env\n')
  for (const path of [
    'keep.log',
    'src/keep.log',
    'src/logs/info',
    'src/logs/dump.log',
    'src/private/hidden',
    'src/.env',
  ])
    writeFileSync(join(root, path), 'sample')
  for (const scope of ['.', 'src'])
    assert.deepEqual(JSON.parse(ws.list('sample', 0, scope)).results, [
      'src/keep.log:1: sample',
      'src/logs/info:1: sample',
    ])
  assert.deepEqual(JSON.parse(ws.list(undefined, 0, 'src/logs')).results, ['src/logs/info'])
  assert.equal(ws.read('src/logs/info', 1, 1), '1: sample')
  ws.prepare('src/keep.log', 'update', 'sample', 'changed').apply()
  assert.equal(ws.read('src/keep.log', 1, 1), '1: changed')
  for (const path of ['keep.log', 'src/logs/dump.log', 'src/private/hidden', 'src/.env'])
    assert.throws(() => ws.read(path, 1, 1))
})
test('search excerpts show late matches and preserve whole Unicode characters', (t) => {
  const root = temp(t)
  const ws = new Workspace(root)
  writeFileSync(join(root, 'lines'), '🌲'.repeat(300) + 'match\nmatch' + '🌲'.repeat(300))
  const { results } = JSON.parse(ws.list('match'))
  assert.equal(results.length, 2)
  for (const line of results) {
    assert.match(line, /match/)
    assert.ok(line.isWellFormed())
    assert.ok(line.length < 340)
  }
})
test('regular text only, including writes after an intervening directory change', (t) => {
  const root = temp(t),
    outside = temp(t),
    ws = new Workspace(root)
  writeFileSync(join(outside, 'original'), 'kept')
  symlinkSync(outside, join(root, 'link'))
  symlinkSync(join(outside, 'original'), join(root, 'sym'))
  linkSync(join(outside, 'original'), join(root, 'hard'))
  writeFileSync(join(root, 'binary'), Buffer.from([0, 1, 2]))
  writeFileSync(join(root, 'invalid'), Buffer.from([255]))
  for (const path of ['link/original', 'sym', 'hard', 'binary', 'invalid'])
    assert.throws(() => ws.read(path, 1, 1))
  const change = ws.prepare('new/file', 'add', '', 'sample')
  symlinkSync(outside, join(root, 'new'))
  assert.throws(() => change.apply())
  assert.equal(existsSync(join(outside, 'file')), false)
  assert.equal(readFileSync(join(outside, 'original'), 'utf8'), 'kept')
})
test('creates, edits, and deletes with exact matches and preserved executable bits', (t) => {
  const root = temp(t),
    ws = new Workspace(root)
  const file = join(root, 'src/note')
  ws.prepare('src/note', 'add', '', 'first\n').apply()
  assert.equal(readFileSync(file, 'utf8'), 'first\n')
  assert.throws(() => ws.prepare('src/note', 'add', '', 'x'))
  assert.throws(() => ws.prepare('src/note', 'delete', 'partial', ''))
  ws.prepare('src/note', 'delete', 'first\n', '').apply()
  assert.equal(existsSync(file), false)
  writeFileSync(file, 'one one\r\ntwo\r\n', { mode: 0o755 })
  assert.throws(() => ws.prepare('src/note', 'update', 'one', 'change'), /unique/)
  ws.prepare('src/note', 'update', 'two', '$&').apply()
  assert.equal(readFileSync(file, 'utf8'), 'one one\r\n$&\r\n')
  assert.equal(statSync(file).mode & 0o777, 0o755 & ~process.umask())
  const pending = ws.prepare('src/note', 'update', '$&', 'three')
  writeFileSync(file, 'other work')
  assert.throws(() => pending.apply(), /changed during review/)
  assert.equal(readFileSync(file, 'utf8'), 'other work')
})
test('creation respects concurrent changes and empty files', (t) => {
  const root = temp(t),
    ws = new Workspace(root)
  const pending = ws.prepare('new', 'add', '', 'first')
  writeFileSync(join(root, 'new'), '')
  assert.throws(() => pending.apply())
  ws.prepare('new', 'update', '', 'second').apply()
  assert.equal(readFileSync(join(root, 'new'), 'utf8'), 'second')
})
const isolated = { skip: process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'), timeout: 7000 }
test('isolated commands run real Node checks with disposable writes', isolated, async (t) => {
  const root = temp(t)
  writeFileSync(join(root, 'sum.js'), 'module.exports=(a,b)=>a+b')
  const result = await runCommand(
    root,
    `node -e "require('assert').equal(require('./sum')(1,2),3)" && echo checked && echo temp > sum.js && touch other && test -z "$OPENAI_API_KEY"`,
    4000,
  )
  assert.equal(result.exit_code, 0, result.aggregated_output)
  assert.match(result.aggregated_output, /checked/)
  assert.equal(existsSync(join(root, 'other')), false)
  assert.equal(readFileSync(join(root, 'sum.js'), 'utf8'), 'module.exports=(a,b)=>a+b')
})
test('command failure, truncation, timeout and abort', isolated, async (t) => {
  const root = temp(t)
  const result = await runCommand(root, 'yes abc | head -c 70000; exit 7', 1000)
  assert.equal(result.exit_code, 7)
  assert.match(result.aggregated_output, /truncated/)
  assert.equal((await runCommand(root, 'sleep 20', 100)).exit_code, 124)
  await assert.rejects(runCommand(root, 'sleep 20', 3000, AbortSignal.timeout(100)), /timeout/i)
})
