# Terminal tools for TypeScript - Review Git diffs and run isolated checks

Search a repository, review a Git diff or run an isolated check from the terminal or TypeScript. You can follow replies as they stream in, resume a saved conversation and approve proposed changes and commands.

Node.js 22.15+ · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/codex-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/codex-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Build the CLI from the repository root. In the help output, look for `exec` to start a task, `resume` to continue it and `review` to inspect changes.

```sh
npm ci
npm run build
node dist/cli.js --help
```

Run `npm test` for an offline check with temporary projects and a local HTTP server.

### Ask about the code

Choose a model that supports streaming and function calls. For the default Responses API endpoint, set `OPENAI_MODEL` and load `OPENAI_API_KEY` through your shell or secret manager.

```sh
node dist/cli.js exec "Where does this project handle command timeouts?"
node dist/cli.js resume --last "Which tests cover that behavior?"
```

`exec` asks about timeouts in read-only mode. `resume --last` picks up the same conversation, so “that behavior” still refers to timeout handling. Use `node dist/cli.js threads --json` to list saved conversations.

## Review changes

Choose a project whose contents you can share with the selected provider. Run `node dist/cli.js review --base main` to review changes since your branch and `main` diverged. The [permissions guide](GUIDE.md#work-interactively) explains file access and command isolation.

## Command line

For a local check, run `node dist/cli.js --version`. Open `node dist/cli.js review --help` to see which changes you can select for review.

[Terminal guide](GUIDE.md) · [TypeScript API](GUIDE.md#use-the-library) · [Streaming example](examples/stream.mjs) · [Development](GUIDE.md#development)

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `codex`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

From the repository root, install the local build in a temporary project and check its version.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
npm --prefix "$app" ls --depth=0
```
