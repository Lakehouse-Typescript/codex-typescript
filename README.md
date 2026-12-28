# Terminal tools for TypeScript — Review code and automate checks

Explore a repository, review a Git diff and run isolated checks from Node.js. The CLI and TypeScript library support streaming replies, saved conversations and approval prompts for edits and commands.

Node.js 22.15+ · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/codex-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/codex-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

From the checkout, build the CLI and display the available commands.

```sh
npm ci
npm run build
node dist/cli.js --help
```

Run `npm test` for an offline check with temporary projects and a local HTTP server.

For a live session, choose a model with streaming and function calls. Set `OPENAI_MODEL` and load `OPENAI_API_KEY` through your shell or secret manager for the default Responses API endpoint.

```sh
node dist/cli.js exec "Where does this project handle command timeouts?"
node dist/cli.js resume --last "Which tests cover that behavior?"
```

The first command asks the model to inspect the project in read-only mode. The second continues that conversation. Use `node dist/cli.js threads --json` to list saved conversations.

## Review changes

Run `node dist/cli.js review --base main` to review changes from the merge base. Choose a project whose contents you can share with the selected provider. The [permissions guide](GUIDE.md#work-interactively) explains file access and command isolation.

[Terminal guide](GUIDE.md) · [TypeScript API](GUIDE.md#use-the-library) · [Streaming example](examples/stream.mjs) · [Development](GUIDE.md#development)
