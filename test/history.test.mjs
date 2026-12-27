import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { answer, setup } from './fixture.mjs'

test('the list and --last compare timestamps by instant within a workspace and endpoint', async (t) => {
  const { cli, client, root, requests } = await setup(t, [answer('continued')])
  function save(title, updatedAt, overrides = {}) {
    const id = randomUUID()
    const release = client.history.lock(id)
    try {
      client.history.save({
        version: 1,
        id,
        workingDirectory: root,
        endpoint: client.endpoint,
        api: 'responses',
        model: 'fixture',
        updatedAt,
        title,
        history: [{ role: 'user', content: title }],
        ...overrides,
      })
    } finally {
      release()
    }
  }
  save('at the second', '2026-01-01T00:00:00Z')
  save('with milliseconds', '2026-01-01T00:00:00.250Z')
  save('earlier offset', '2026-01-01T02:30:00+03:00')
  save('other project', '2026-01-02T00:00:00Z', { workingDirectory: root + '/other' })
  save('other endpoint', '2026-01-02T00:00:00Z', { endpoint: 'https://example.org' })
  save('bad timestamp', 'invalid')
  assert.deepEqual(
    client.listThreads(root).map(({ title }) => title),
    ['with milliseconds', 'at the second', 'earlier offset'],
  )
  const result = await cli(['exec', 'resume', '--last', 'continue'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(requests[0].body.input[0].content, 'with milliseconds')
})
