# Operating details

## Requests and events

The default protocol is streaming Responses. Choose `--api chat` for streaming Chat Completions. Each protocol supports function calls, text deltas, usage reporting, and structured results with compatible models. The client requests stateless Responses and carries the completed output and tool results into later requests. Chat requests use role-based messages and matching tool call IDs.

A turn starts with `thread.started` and `turn.started`. The stream includes `message.delta` for incremental text, `item.started` for a proposed command and `item.completed` for tool results and messages. A terminal `turn.completed` includes cumulative token counts. A terminal `turn.failed` includes a diagnostic. The buffered `run()` method returns items, final text and usage on success and rejects on failure.

The default limit is 24 model requests per turn. Use `--max-steps` for a different limit between 1 and 500. The final request is reserved for an answer. Use `--timeout` for the request deadline in milliseconds, including streaming. It defaults to 120000. The command timeout defaults to 30000 milliseconds. Timed-out commands report exit status 124.

## Workspace data

Start in a trusted project directory. The chosen endpoint receives prompts, attachments, root project instructions, requested file excerpts, tool results and prior conversation content. Use `--no-tools` with a fresh conversation to work from explicit input alone. Use `--ephemeral` to keep that conversation in memory.

File tools follow nested Git ignore rules and skip version-control directories, dependency folders, environment files, and several common key and credential paths. They work with single-link regular UTF-8 files up to 1 MiB through real directories. Use a separate workspace for private material. Command access includes ignored files and follows the separate approval controls in the [README](README.md).

| Operation | Behavior |
| --- | --- |
| List and search | Up to 100 results per page across 50,000 entries, with a 32 MiB search budget. Narrow the directory for larger trees. |
| Read | One-based line ranges up to 500 lines and 24,000 characters per call |
| Update | One unique, exact text match, with a fresh content and permission check after review |
| Create | New file at a relative path, with parent directories created as needed |
| Delete | Exact whole-file match and an empty replacement |
| Git review | Up to 200 tracked paths, 100,000 patch characters and 12,000 characters of untracked paths. Git output is bounded at 8 MiB per invocation. |
| Command | Fresh Linux overlay, isolated network, temporary home, combined output up to 24,000 characters |
| Images | PNG, JPEG, GIF or WebP, up to 20 MiB each |

## Conversation storage

Completed turns use private JSON files in `~/.codex-typescript/sessions`. Place `CODEX_TYPESCRIPT_HOME` outside projects to move the storage directory. Files contain conversation text, attachments and tool results. Use a private directory on a trusted filesystem. Resume checks the canonical workspace and API endpoint, restores the previous model and protocol by default, and uses the permissions supplied for the current invocation.

Each turn holds an exclusive lock while running. The latest completed conversation replaces the prior file atomically. After an interrupted turn, inspect the working tree before continuing. If a process was forcibly terminated, confirm it has exited before removing the particular stale lock named in the diagnostic. Start a new conversation for a fresh context window.

## Local checks

The suite exercises both streaming protocols against local HTTP fixtures, validates structured results, runs CLI subprocesses, constructs temporary Git repositories and executes isolated Node checks. The package smoke test installs the generated tarball in a new directory, checks the executable, compiles a typed consumer and runs it. Use `npm run test:package` to repeat that check separately.
