#!/usr/bin/env node
// MCP server for a folder of per-area context files (job search, a course, a side project...).
// Tools: list_contexts, get_context, update_context. Each context is also an MCP resource
// (context://<name>), so clients that support resources can attach it directly.

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  McpError,
  ErrorCode,
} from "@modelcontextprotocol/sdk/types.js";
import { ContextStore, parentName } from "./src/contexts.js";
import { GitSync } from "./src/git.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const CONTEXTS_DIR = path.resolve(process.env.CONTEXTS_DIR || path.join(here, "contexts"));
const GIT_SYNC = /^(1|true|yes|on)$/i.test(process.env.CONTEXT_GIT_SYNC ?? "");

const store = new ContextStore(CONTEXTS_DIR);
const sync = new GitSync(CONTEXTS_DIR, { enabled: GIT_SYNC, codeRepo: here });
const log = (...args) => console.error("[context-library]", ...args); // stdout is the MCP channel
const URI_PREFIX = "context://";

const TOOLS = [
  {
    name: "list_contexts",
    description:
      "List the user's saved contexts: one per area of their work or life (a job search, a course, " +
      "a project), with a one-line description and the date each was last updated. A large area has " +
      "sub-contexts, indented under it and named parent/child, for parts of it such as one client or " +
      "project. Call this when the user asks to load a context and you don't know its exact name.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_context",
    description:
      "Load one of the user's saved contexts by name: its goal, current state, decisions, people and " +
      "links, open questions, next steps and log. Treat it as background the user would otherwise " +
      "have to retype. If it has sub-contexts they're listed after it; load one by its full " +
      "parent/child name when the conversation is about that part.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Context name, such as job-search or job-search/acme (see list_contexts).",
        },
      },
      required: ["name"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "update_context",
    description:
      "Change one of the user's saved contexts, or create one with create: true. Name it parent/child " +
      "to put it under an existing context, so detail about one part stays out of the parent. Only the sections " +
      "you pass are replaced; everything else, including the log, is kept. Show the user the changes " +
      "you plan to make and get their OK before calling this.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "Context name, lowercase kebab-case, such as job-search, or job-search/acme for a sub-context.",
        },
        sections: {
          type: "object",
          additionalProperties: { type: "string" },
          description:
            'Sections to replace, keyed by their heading without "## ", such as {"Current state": "..."}. ' +
            "Each value becomes that section's whole body, so it can't contain # or ## headings. A heading that doesn't exist yet is added " +
            'before the Log. Passing "Log" rewrites the log, for condensing a long one.',
        },
        log: { type: "string", description: "One line to append to the Log, dated today." },
        description: { type: "string", description: "One-line summary shown by list_contexts." },
        create: {
          type: "boolean",
          description: "Create the context from the template if it doesn't exist. Default false.",
        },
        title: {
          type: "string",
          description: "Title for a new context. Defaults to the name in title case.",
        },
      },
      required: ["name"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
];

const contextLine = (c) =>
  `- ${c.name}${c.updated ? ` (updated ${c.updated})` : ""}` +
  `${c.description ? `: ${c.description}` : ""}${c.error ? ` [${c.error}]` : ""}`;

// A context's file, followed by a note on the contexts above and below it.
async function loadContext(name) {
  const text = await store.read(name);
  const notes = [];
  const parent = parentName(name.trim());
  if (parent) notes.push(`This is a sub-context of ${parent}; load that too for the wider background.`);
  const children = await store.children(name);
  if (children.length) {
    notes.push(
      `Sub-contexts of ${name.trim()} (load one with get_context when it's relevant):\n\n` +
        children.map(contextLine).join("\n"),
    );
  }
  if (!notes.length) return text;
  return `${text.trimEnd()}\n\n---\n\nNot part of the saved file:\n\n${notes.join("\n\n")}\n`;
}

const withWarning = (text, warning) => (warning ? `${text}\n\nWarning: ${warning}` : text);

async function callTool(name, args = {}) {
  if (name === "list_contexts") {
    const warning = await sync.pull();
    const items = await store.list();
    const lines = items.map((c) => "  ".repeat(c.name.split("/").length - 1) + contextLine(c));
    const empty = existsSync(CONTEXTS_DIR)
      ? "No contexts yet."
      : "No contexts yet: the folder doesn't exist. update_context with create: true makes it, " +
        "or copy the examples from examples/contexts in the context-library-mcp repo.";
    return withWarning(
      `Contexts folder: ${CONTEXTS_DIR}\n\n${lines.length ? lines.join("\n") : empty}`,
      warning,
    );
  }
  if (name === "get_context") {
    const warning = await sync.pull();
    return withWarning(await loadContext(args.name), warning);
  }
  if (name === "update_context") {
    const pullWarning = await sync.pull({ force: true });
    const {
      name: saved,
      file,
      created,
      text,
    } = await store.update(args.name, {
      sections: args.sections ?? {},
      log: args.log,
      description: args.description,
      create: Boolean(args.create),
      title: args.title,
    });
    const pushWarning = await sync.commitAndPush(file, `${created ? "Add" : "Update"} ${saved} context`);
    const warning = [pullWarning, pushWarning].filter(Boolean).join("; ");
    return withWarning(`${created ? "Created" : "Updated"} ${file}\n\n${text}`, warning);
  }
  throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
}

const server = new Server(
  { name: "context-library", version: "0.1.0" },
  { capabilities: { tools: {}, resources: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  try {
    const text = await callTool(req.params.name, req.params.arguments);
    return { content: [{ type: "text", text }] };
  } catch (err) {
    if (err instanceof McpError) throw err;
    return { content: [{ type: "text", text: err.message }], isError: true };
  }
});

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: (await store.list()).map((c) => ({
    uri: `${URI_PREFIX}${c.name}`,
    name: c.name,
    description: c.description,
    mimeType: "text/markdown",
  })),
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  const { uri } = req.params;
  if (!uri.startsWith(URI_PREFIX)) throw new McpError(ErrorCode.InvalidParams, `Unknown resource: ${uri}`);
  try {
    const warning = await sync.pull();
    if (warning) log(warning); // a resource has nowhere to show it
    const text = await loadContext(uri.slice(URI_PREFIX.length));
    return { contents: [{ uri, mimeType: "text/markdown", text }] };
  } catch (err) {
    throw new McpError(ErrorCode.InvalidParams, err.message);
  }
});

await server.connect(new StdioServerTransport());
log(`serving contexts from ${CONTEXTS_DIR}${GIT_SYNC ? " (git sync on)" : ""}`);
