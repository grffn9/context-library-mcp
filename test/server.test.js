// Starts the real server over stdio against a temporary contexts folder.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let dir;
let client;

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "ctx-server-"));
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, "server.js")],
      env: { ...process.env, CONTEXTS_DIR: dir, CONTEXT_GIT_SYNC: "" },
      stderr: "ignore",
    }),
  );
});

after(async () => {
  await client?.close();
  await rm(dir, { recursive: true, force: true });
});

const call = async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  return { text: res.content[0].text, isError: Boolean(res.isError) };
};

test("create, list, load, and update a context through the tools", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["get_context", "list_contexts", "update_context"]);

  assert.match((await call("list_contexts")).text, /No contexts yet\./);

  const created = await call("update_context", {
    name: "job-search",
    create: true,
    description: "ML job hunt",
    sections: { "Current state": "Resume ready." },
  });
  assert.equal(created.isError, false);
  assert.match(created.text, /^Created /);

  assert.match((await call("list_contexts")).text, /- job-search \(updated \d{4}-\d\d-\d\d\): ML job hunt/);

  await call("update_context", { name: "job-search", log: "Applied to two roles." });
  const loaded = await call("get_context", { name: "job-search" });
  assert.match(loaded.text, /## Current state\n\nResume ready\./);
  assert.match(loaded.text, /- \d{4}-\d\d-\d\d: Applied to two roles\./);
});

test("contexts are exposed as resources", async () => {
  const { resources } = await client.listResources();
  assert.ok(resources.some((r) => r.uri === "context://job-search"));
  const { contents } = await client.readResource({ uri: "context://job-search" });
  assert.match(contents[0].text, /# Job Search/);
});

test("bad input comes back as a tool error, not a crash", async () => {
  assert.equal((await call("get_context", { name: "missing" })).isError, true);
  assert.equal((await call("update_context", { name: "../escape", create: true })).isError, true);
  assert.equal((await call("update_context", { name: "new-one" })).isError, true);
});
