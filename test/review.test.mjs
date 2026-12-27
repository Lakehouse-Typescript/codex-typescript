import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { reviewPrompt } from '../dist/index.js'
import { setup } from './fixture.mjs'

async function repo(t) {
  const { root } = await setup(t)
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd: root },
    )
  git('init', '-q', '-b', 'main')
  const write = (path, text) => writeFileSync(join(root, path), text)
  const review = (options) => reviewPrompt({ workingDirectory: root, ...options })
  return { git, write, review }
}
test('scoped review includes staged, unstaged and new paths and excludes private files', async (t) => {
  const { git, write, review } = await repo(t)
  write('note', 'one\n')
  git('add', 'note')
  assert.match(review({ uncommitted: true }), /\+one/)
  git('commit', '-qm', 'chore: baseline')
  assert.throws(() => review({ uncommitted: true }), /No reviewable/)
  write('note', 'two\n')
  write('another file', 'text\n')
  write('.env', 'PRIVATE')
  git('add', 'another file', '.env')
  write('extra', 'check')
  const prompt = review({ uncommitted: true, focus: 'Focus on names' })
  assert.match(prompt, /Focus on names/)
  assert.match(prompt, /\+two/)
  assert.match(prompt, /\+text/)
  assert.match(prompt, /extra/)
  assert.doesNotMatch(prompt, /PRIVATE|\.env/)
})
test('branch and commit review use the requested revisions', async (t) => {
  const { git, write, review } = await repo(t)
  write('file', 'a')
  git('add', 'file')
  git('commit', '-qm', 'chore: initial')
  git('switch', '-qc', 'two')
  write('file', 'b')
  git('commit', '-qam', 'fix: update')
  write('file', 'c')
  assert.match(review({ base: 'main' }), /\+b/)
  assert.match(review({ commit: 'HEAD' }), /\+b/)
  assert.doesNotMatch(review({ commit: 'HEAD' }), /\+c/)
  assert.throws(() => review({ base: 'main', uncommitted: true }), /one review/)
  assert.throws(() => review({ commit: '--help' }), /revision/)
})
