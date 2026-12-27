import { Codex } from 'codex-typescript'

const client = new Codex()
const thread = client.startThread({ ephemeral: true })
const { events } = await thread.runStreamed('Which files define how to build this project?')
for await (const event of events) {
  if (event.type === 'message.delta') process.stdout.write(event.delta)
  if (event.type === 'turn.completed') console.log()
  if (event.type === 'turn.failed') throw new Error(event.error.message)
}
