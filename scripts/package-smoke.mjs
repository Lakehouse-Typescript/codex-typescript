import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

const dir = mkdtempSync(join(tmpdir(), 'codex-typescript-consumer-'))
try {
  const pack = execFileSync('npm', ['pack', '--silent', '--pack-destination', dir], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .at(-1)
  const run = (bin, args) =>
    execFileSync(bin, args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
  run('npm', [
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--prefer-offline',
    './' + pack,
    '@types/node@>=22.15',
  ])
  const installed = JSON.parse(
    readFileSync(join(dir, 'node_modules', 'codex-typescript', 'package.json'), 'utf8'),
  )
  assert.equal(installed.name, 'codex-typescript')
  for (const command of ['codex', 'codex-typescript']) {
    const bin = join(dir, 'node_modules', '.bin', command)
    assert.match(run(bin, ['--help']), /^Codex TypeScript[\s\S]*workspace-write/)
    assert.equal(run(bin, ['--version']).trim(), installed.version)
  }
  writeFileSync(
    join(dir, 'consumer.ts'),
    `
 import { Codex, type ThreadEvent, type Turn, type CommandExecutor } from 'codex-typescript'
 const client=new Codex({model:'example'})
 const commandExecutor:CommandExecutor={async execute({command,signal}){
   signal.throwIfAborted()
   return {exit_code:0,aggregated_output:command}
 }}
 client.startThread({commandExecutor,allowCommands:true,approve:()=>false})
 const thread=client.startThread({sandboxMode:'workspace-write',approve:request=>request.type==='edit' && request.kind==='add'})
 if(thread.id!==null) throw new Error('Expected a new conversation')
 async function followUp():Promise<Turn> {
   const {events}=await thread.runStreamed('inspect')
   for await (const event of events) report(event)
   return thread.run('summarize')
 }
 function report(event:ThreadEvent){if(event.type==='message.delta') console.log(event.delta)}
 `,
  )
  run(resolve('node_modules/.bin/tsc'), [
    '--strict',
    '--module',
    'NodeNext',
    '--types',
    'node',
    '--target',
    'es2023',
    'consumer.ts',
  ])
  run(process.execPath, ['consumer.js'])
  console.log('Installed package, executable and typed consumer passed.')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
