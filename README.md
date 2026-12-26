# context-library-mcp

[![CI](https://github.com/grffn9/context-library-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/grffn9/context-library-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 20+](https://img.shields.io/badge/node-20%2B-blue.svg)

An [MCP](https://modelcontextprotocol.io) server that keeps one markdown **context** file per area of your work or life (a job search, a course, a side project) and lets every AI tool you use load and update it. Instead of retyping background at the start of each chat, you say _"load my job-search context"_.

## Why

You probably use more than one AI tool: Claude Code in the terminal, Copilot in your editor, a desktop chat app. Each one starts every conversation knowing nothing about what you're working on. context-library-mcp gives them all the same small set of files to read from and write back to, through MCP:

- **One source of truth.** Decisions made in one tool are there in the next, because they all read the same files.
- **Plain markdown.** Contexts are ordinary files you can read, edit by hand, diff and back up.
- **Safe updates.** `update_context` replaces only the sections you pass and, if you give it one, appends a dated log line. The other sections keep their text, so a model never has to rewrite a whole file. Updates from several tools at once take turns.
- **Sub-contexts.** A context that outgrows one file can be split into `parent/child` contexts, such as one per client or project, and models load only the parts they need.
- **Optional git sync.** With `CONTEXT_GIT_SYNC=true`, loading a context pulls first (at most once a minute) and each update is committed and pushed, so the same contexts follow you across machines.

It's the companion to [prompt-library-mcp](https://github.com/grffn9/prompt-library-mcp): prompts hold reusable instructions, and contexts hold the current state of each area.

## Tools

| Tool             | What it does                                                                                                                            |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `list_contexts`  | Lists every context with its one-line description and last-updated date, sub-contexts indented under their parent.                      |
| `get_context`    | Loads one context by name. On a parent, it also lists the sub-contexts (without their contents); on a sub-context, it names the parent. |
| `update_context` | Replaces the sections you pass, appends a dated log line, or creates a context (`create: true`) from the template.                      |

Each context is also an MCP **resource**, `context://<name>`, so clients that support resources (such as Claude Code's `@` menu) can attach it directly.

## Install

Requires Node.js 20+ and, for sync, git.

```bash
git clone https://github.com/grffn9/context-library-mcp.git
cd context-library-mcp
npm install
npm test
```

### Where your contexts live

Your contexts are personal, so they don't belong in this repo: `contexts/` is gitignored. The server reads `contexts/` inside this folder unless you set `CONTEXTS_DIR`.

The recommended setup is a **separate private git repo** for your contexts, cloned into `contexts/`. Git commands run inside that folder, so with `CONTEXT_GIT_SYNC=true` every update is committed and pushed to your private repo. If `contexts/` is only a plain folder inside this clone, sync is skipped with a warning, so it never touches this repo.

```bash
# Use an existing private contexts repo:
git clone https://github.com/<you>/contexts.git contexts

# Or start a new one from the fictional examples (uses the GitHub CLI):
cp -r examples/contexts contexts        # PowerShell: Copy-Item -Recurse examples/contexts contexts
cd contexts
git init -b main
git add .
git commit -m "Start contexts from the examples"
gh repo create contexts --private --source . --push
```

The examples in [`examples/contexts`](examples/contexts) belong to a made-up person: a job search and a side project with one sub-context. Rewrite or delete them once you have your own. If you don't want sync at all, `contexts/` can be a plain folder; the server creates it on the first `update_context` with `create: true`.

## Configure your AI tools

### Claude Code

```bash
claude mcp add -e CONTEXT_GIT_SYNC=true --scope user context-library node /path/to/context-library-mcp/server.js
```

Keep the options before the server name and leave out `--`: `-e` takes several values, and in PowerShell the npm `claude.ps1` shim strips a bare `--`, so `-e` would swallow the command. If you need `--` in PowerShell, call `claude.cmd` instead of `claude`. On Windows, use forward slashes in the path, such as `C:/dev/context-library-mcp/server.js`.

### GitHub Copilot (VS Code), Claude Desktop, Antigravity and other MCP clients

Add the same command to the client's MCP config:

```json
{
  "context-library": {
    "command": "node",
    "args": ["/path/to/context-library-mcp/server.js"],
    "env": { "CONTEXT_GIT_SYNC": "true" }
  }
}
```

VS Code puts it under `"servers"` in its user MCP config. Claude Desktop and Antigravity put it under `"mcpServers"`.

### Settings

| Variable           | Default                  | What it does                                                                                                                                       |
| ------------------ | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONTEXTS_DIR`     | `contexts/` in this repo | Folder holding the context files. Point it anywhere, such as a private repo cloned elsewhere.                                                      |
| `CONTEXT_GIT_SYNC` | off                      | `true` pulls (at most once a minute) before reads, and commits and pushes after each update. Git errors become warnings; the file is always saved. |

Don't put secrets, passwords or API keys in contexts: every AI tool you connect can read them.

## Context files

Each context is `<CONTEXTS_DIR>/<name>.md`, where the name is lowercase kebab-case (`job-search`, `cs-4804`). Files and folders whose names don't fit, such as `_template.md` or `README.md`, are ignored. A file that differs only in case, such as `Job-Search.md`, has to be renamed before `job-search` can be used.

```markdown
---
description: Data engineering job search, spring 2027
updated: 2026-12-08
---

# Job Search

## Goal

## Current state

## Decisions

## People and links

## Open questions

## Next steps

## Log

- 2026-11-20: Context created.
```

New contexts start from a built-in template with those sections. To use your own, add `<CONTEXTS_DIR>/_template.md`, with frontmatter if you like. Edit the files by hand whenever you like; the server re-reads them on every request.

### Sub-contexts

When one part of an area, such as a client or a project, needs more detail than belongs in the main file, give it its own context named `parent/child`. It's saved in a folder named after the parent:

```
contexts/
├── seedling.md                 seedling
└── seedling/
    └── beta-testers.md         seedling/beta-testers
```

- `list_contexts` shows sub-contexts indented under their parent.
- `get_context` on the parent returns only the parent's file, followed by a list of its sub-contexts with their descriptions, so a model loads just the ones it needs. On a sub-context, it names the parent.
- `update_context` with `create: true` and a `parent/child` name makes one. The parent has to exist first.

Sub-contexts can have their own sub-contexts. The parent should keep a line or two on each part and leave the detail to the sub-context, so facts don't end up in two places.

## Usage

In any connected client:

- _"What contexts do I have?"_ calls `list_contexts`.
- _"Load my job-search context"_ calls `get_context`.
- _"Load the Seedling beta testers context"_ calls `get_context` with `seedling/beta-testers`.
- _"Update my job-search context with what we decided"_ calls `update_context`, for example:

```json
{
  "name": "job-search",
  "sections": { "Current state": "Two onsites booked; waiting on the take-home." },
  "log": "Booked onsites with two companies."
}
```

The `new-context` and `update-context` prompts in [prompt-library-mcp](https://github.com/grffn9/prompt-library-mcp) wrap these into guided flows: an interview to start a context or sub-context, and an end-of-session pass that proposes changes (and splitting a context that has grown too large) for you to approve.

## Develop

```bash
npm test             # node:test, including a real stdio round trip; never reads your real contexts
npm run lint         # ESLint
npm run format:check # Prettier
```

CI runs the tests on Windows, macOS and Linux with Node 20 and 22, plus lint and format checks, and fails if anything under `contexts/` is ever committed.

## How it was built

This server was written with AI coding agents, mainly Claude Code. Changes come with tests, and CI runs them on every pull request.

Known limits:

- Sections are found by their `## ` headings. The underlined heading style (`---` below the text) isn't recognized, so it counts as part of the section above it.
- Updates save the file with LF line endings and may reformat the frontmatter. Its values are kept as written.
- An update is refused, with nothing saved, if a code block that is never closed makes it unclear where a section ends, or if the file has unresolved merge conflicts.
- Sync only fast-forwards. If two machines both commit before pulling, updates are still saved and committed locally, with a warning, until you merge by hand.
- A context is passed to the model as plain text, so instructions hidden in one would reach every tool that loads it.

## License

[MIT](LICENSE).
