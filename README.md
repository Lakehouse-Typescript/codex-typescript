# Codex TypeScript — Terminal workflows and library

Explore a repository, review changes, and run checks from a terminal or a TypeScript program. This independent TypeScript implementation handles conversation history, model requests, tool calls, and approvals in Node.js.

Node.js 22.15+ · [Quick start](#quick-start) · [Review a change](#review-a-change) · [Use the library](#use-the-library) · [Features](FEATURES.md) · [Streaming example](examples/stream.mjs) · [Development](#development) · [License](#license)

## Quick start

Build the CLI from the project directory and display the available commands.

```sh
npm ci
npm run build
node dist/cli.js --help
```

Run `npm test` for an offline check. The suite uses temporary projects and a
local HTTP server. It exercises streaming replies, command approvals, and
conversation history.

### Start and resume a conversation

For a live conversation, choose a model that supports streaming and function calls. Set `OPENAI_MODEL` and load `OPENAI_API_KEY` through your shell or secret manager for the default Responses API endpoint.

```sh
node dist/cli.js exec "Where does this project handle command timeouts?"
node dist/cli.js resume --last "Which tests cover that behavior?"
```

Use `node dist/cli.js threads --json` to see saved conversations for the current
directory and endpoint, newest first. Both `resume --last` and `fork --last`
select the first conversation in that list. In TypeScript, `client.latestThread()`
finds the same entry in a single pass and returns `undefined` for an empty history.

For a local Chat Completions server, select its URL and an installed model. This example uses a small model for a short task.

```sh
node dist/cli.js exec --api chat --base-url http://127.0.0.1:11434/v1 \
  --model qwen2.5:0.5b --ephemeral "Read the first line of README.md"
```

Use `OPENAI_BASE_URL` to keep the same endpoint across commands. Custom endpoints use `CODEX_TYPESCRIPT_API_KEY` for authentication. Loopback servers accept a local placeholder by default. Remote URLs use HTTPS.

## Work interactively

```sh
node dist/cli.js -C /path/to/project -s workspace-write --commands
```

Type a request and press Enter. For example, try “Find why the sum test fails, propose a fix, and rerun just that test.” Each proposed file change includes a unified diff. Each proposed command shows the shell input. Enter `y` to approve once or press Enter to decline. Use `/status` for the current thread ID, `/threads` for history, `/resume ID` or `/fork ID` to continue, `/new` to start fresh, and `/exit` to finish.

| Goal | Options |
| --- | --- |
| Answer from the prompt and conversation | `--no-tools` |
| Inspect project files | Default read-only mode |
| Review individual changes | `-s workspace-write` |
| Review individual commands | `--commands` |
| Apply edits automatically in a trusted workspace | `-s workspace-write --apply` |
| Run commands automatically in an isolated copy | `--allow-commands` |
| Keep a new conversation in memory | `--ephemeral` |

File changes take effect individually as soon as you approve them. They remain in your working tree after a later interruption or failed check. Inspect them with `git diff` and `git status`.

Commands use Linux, Bubblewrap at `/usr/bin/bwrap`, user namespaces, temporary overlay support, and a merged `/usr`. Each command sees the entire workspace, **including ignored files**, together with read-only system tools and a fresh environment. The process runs offline. Its output goes back to the selected model. Review commands carefully and choose a project directory containing only material you can share. Build products live for one command, so group dependent steps in a single shell invocation.

## Review a change

```sh
node dist/cli.js review --uncommitted "Focus on error handling"
node dist/cli.js review --base main
node dist/cli.js review --commit HEAD
```

The first command provides a combined tracked diff and the names of untracked files for inspection. The branch comparison uses the merge base with the requested ref. Commit review uses the first parent. All three run in read-only mode. Use plain `review` for a broader project review.

## Automate a task

```sh
printf 'Explain the following output' | node dist/cli.js exec -
node dist/cli.js exec --json --ephemeral "Trace the request path"
node dist/cli.js exec -o summary.txt "Summarize the build"
node dist/cli.js exec -i screenshot.png "Describe the visible error"
```

Plain `exec` writes the final answer to stdout and progress to stderr. With `--json`, stdout contains one event per line. Use `turn.completed` as the success signal. `turn.failed` carries the error and the CLI exits with status 1. Use `--output-schema FILE` with a trusted JSON Schema to request a structured result and validate it locally. The image path resolves from the workspace. Schema and output paths resolve from the invoking directory.

When piping events to another process, read stdout one line at a time and
keep stderr separate. Wait for the command to exit and check its status
before treating the final output file as complete.

## Use the library

Build a local package with `npm pack`, then install the resulting tarball in a consuming project. The package provides `codex` and `codex-typescript` in the project’s local `node_modules/.bin` directory. Run `./node_modules/.bin/codex-typescript --help` to select this implementation explicitly.

```ts
import { Codex, reviewPrompt } from 'codex-typescript'

const client = new Codex()
const thread = client.startThread({ workingDirectory: process.cwd() })
const result = await thread.run(reviewPrompt({ uncommitted: true }))
console.log(result.finalResponse, result.usage)

const followUp = await thread.run('Which finding is easiest to reproduce?')
console.log(followUp.finalResponse)
```

For edits, supply a decision function. This example limits automatic approval to a new file in a disposable project.

```ts
const scratch = client.startThread({
  workingDirectory: '/path/to/disposable/project',
  sandboxMode: 'workspace-write',
  ephemeral: true,
  approve: (request) =>
    request.type === 'edit' && request.kind === 'add' && request.path === 'summary.md',
})
await scratch.run('Read README.md and create summary.md with a short overview.')
```

Use `thread.runStreamed()` for incremental output, `client.listThreads()` to find past conversations, and `client.resumeThread(id)` or `client.forkThread(id)` to continue one. Pass an `AbortSignal` as `{ signal }` to either run method. See [the streaming example](examples/stream.mjs) and [operating details](FEATURES.md).

### Run approved commands with OpenShell

Set `commandExecutor` on a thread to choose a trusted execution backend. The built-in Bubblewrap runner stays the default. Both `allowCommands` and an explicit approval are required.

With [openshell-typescript](https://github.com/Lakehouse-Typescript/openshell-typescript) installed alongside this library, this example allows one check on a single file.

```ts
import { Codex } from 'codex-typescript'
import { createOpenShellExecutor } from 'openshell-typescript'

const thread = new Codex().startThread({
  allowCommands: true,
  approve: (request) => request.type === 'command' && request.command === 'node --check src/app.js',
  commandExecutor: createOpenShellExecutor({ files: ['src/app.js'] }),
})
await thread.run('Run node --check src/app.js and explain the result.')
```

Each command gets a new local OpenShell sandbox with just the selected project files. Approved edits are visible at the next invocation. Generated files are discarded. See [executor behavior](FEATURES.md#custom-command-executors) for the API and trust requirements.

Pass `{ signal }` to `startThread` to stop all turns in that thread. A signal
on `run` or `runStreamed` applies to just that turn.

When you cancel `thread.run(input, { signal })`, the error keeps the message `Turn cancelled` and carries your signal's reason in `error.cause`. The thread is ready for the next turn.

## Development

```sh
npm run check
```

This runs formatting checks, strict TypeScript checks, the test suite, and a clean install of the packed CLI and library. The package check compiles and runs a separate TypeScript consumer. The command integration tests use Bubblewrap on Linux.

For the optional OpenShell check, install a build of `openshell-typescript` that exports `createOpenShellExecutor`, run `npm run build`, then run `node --test scripts/openshell-smoke.mjs` on a supported Linux host. It uses a local model fixture and real sandboxes.

### Check a streamed reply locally

The client tests use a local HTTP endpoint to replay streamed tool calls,
track usage and follow a declined command through to its final response.

```sh
npm run build
node --test test/client.test.mjs
```

## License

[Apache License 2.0](LICENSE)
