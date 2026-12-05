# context-library-mcp

An [MCP](https://modelcontextprotocol.io) server that keeps one markdown **context** file per area of your work (a job search, a course, a side project) and lets any AI tool load and update it. Instead of retyping background at the start of every chat, you say _"load my job-search context"_.

It's the companion to `prompt-library-mcp`: prompts hold reusable instructions, and contexts hold the current state of each area.

- **Tools:** `list_contexts`, `get_context(name)` and `update_context(name, …)`.
- **Resources:** each context is also `context://<name>`, so clients that support resources (such as Claude Code's `@` menu) can attach it directly.
- **Safe updates:** `update_context` replaces only the sections you pass and appends dated log lines, so the model never rewrites a whole file and nothing else gets lost.
- **Optional git sync:** with `CONTEXT_GIT_SYNC=true`, reads pull first and each update is committed and pushed, so the same contexts follow you across machines.

## Setup

Requires Node.js 20+ and, for sync, git.

```bash
git clone <your-repo-url> context-library-mcp
cd context-library-mcp
npm install
npm test
```

### Claude Code

```bash
claude mcp add -e CONTEXT_GIT_SYNC=true --scope user context-library node /path/to/context-library-mcp/server.js
```

Keep the options before the server name and leave out `--`: `-e` takes several values, and in PowerShell the npm `claude.ps1` shim strips a bare `--`, so `-e` would swallow the command. If you need `--` in PowerShell, call `claude.cmd` instead of `claude`. On Windows, use forward slashes in the path, such as `C:/dev/context-library-mcp/server.js`.

### GitHub Copilot (VS Code), Claude Desktop, Antigravity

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

## Configuration

| Variable           | Default                  | What it does                                                                                                                                       |
| ------------------ | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONTEXTS_DIR`     | `contexts/` in this repo | Folder holding the context files. Point it at a separate private repo if you'd rather keep data apart from code.                                   |
| `CONTEXT_GIT_SYNC` | off                      | `true` pulls (at most once a minute) before reads, and commits and pushes after each update. Git errors become warnings; the file is always saved. |

Keep the repo private: the contexts are personal. Don't put secrets, passwords or API keys in them.

## Context files

Each context is `<CONTEXTS_DIR>/<name>.md`, where the name is lowercase kebab-case (`job-search`, `cs-4804`). Files whose names don't fit, such as `_template.md` or `README.md`, are ignored.

```markdown
---
description: ML internship and new-grad search, summer 2027
updated: 2026-12-05
---

# Job Search

## Goal

## Current state

## Decisions

## People and links

## Open questions

## Next steps

## Log

- 2026-12-05: Context created.
```

New contexts start from a built-in template with those sections. To use your own, add `<CONTEXTS_DIR>/_template.md`. Edit the files by hand whenever you like; the server re-reads them on every request.

## Usage

In any connected client:

- _"What contexts do I have?"_ calls `list_contexts`.
- _"Load my job-search context"_ calls `get_context`.
- _"Update my job-search context with what we decided"_ calls `update_context`, for example:

```json
{
  "name": "job-search",
  "sections": { "Current state": "Two onsites booked; waiting on the take-home." },
  "log": "Booked onsites with two companies."
}
```

The `new-context` and `update-context` prompts in `prompt-library-mcp` wrap these into guided flows: an interview to start a context, and an end-of-session pass that proposes changes for you to approve.

## Development

```bash
npm test             # node:test, including a real stdio round trip
npm run lint         # ESLint
npm run format:check # Prettier
```
