import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Codex } from '../dist/index.js'

export function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'codex-typescript-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

export function call(name, args, id = randomUUID()) {
  return { type: 'function_call', name, arguments: JSON.stringify(args), call_id: id, status: 'completed' }
}
export function answer(text) {
  return {
    type: 'message',
    id: randomUUID(),
    role: 'assistant',
    phase: 'final_answer',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  }
}

export function streamEvents(...events) {
  return (res) =>
    res
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
}

export async function setup(t, ...replies) {
  const dir = temp(t)
  const root = join(dir, 'repo'),
    home = join(dir, 'state')
  mkdirSync(root)
  const requests = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ url: req.url, headers: req.headers, body: JSON.parse(body) })
    const reply = replies.shift()
    if (typeof reply === 'function') return reply(res)
    if (!reply)
      return res
        .writeHead(400, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'Unexpected request' } }))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (event) => res.write('data: ' + JSON.stringify(event) + '\r\n\r\n')
    for (const item of reply)
      if (item.type === 'message') {
        for (const delta of item.content[0].text.match(/.{1,3}/gsu) ?? [])
          send({ type: 'response.output_text.delta', item_id: item.id, delta })
      }
    send({
      type: 'response.completed',
      response: {
        status: 'completed',
        output: reply,
        usage: {
          input_tokens: 4,
          output_tokens: 3,
          input_tokens_details: { cached_tokens: 1 },
          output_tokens_details: { reasoning_tokens: 2 },
        },
      },
    })
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
  const config = { baseUrl, model: 'fixture', stateDirectory: home }
  const client = new Codex(config)
  const start = (opts) => client.startThread({ workingDirectory: root, ...opts })
  function spawnCli(args) {
    return spawn(process.execPath, [fileURLToPath(new URL('../dist/cli.js', import.meta.url)), ...args], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        CODEX_TYPESCRIPT_HOME: home,
        OPENAI_MODEL: 'fixture',
        OPENAI_BASE_URL: baseUrl,
      },
      timeout: 20000,
      killSignal: 'SIGKILL',
    })
  }
  async function cli(args, stdin = '') {
    const child = spawnCli(args)
    let stdout = '',
      stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
    child.stdin.end(stdin)
    const [code] = await once(child, 'close')
    return { stdout, stderr, code }
  }
  return { dir, root, home, requests, config, client, start, cli, spawnCli }
}
