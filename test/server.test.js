// Starts the real server over stdio against a temporary contexts folder.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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

test("sub-contexts are listed under their parent and linked both ways", async () => {
  await call("update_context", {
    name: "job-search/acme",
    create: true,
    description: "Acme ML role",
    sections: { Goal: "Get the Acme offer." },
  });

  const list = (await call("list_contexts")).text;
  assert.match(list, /\n- job-search \(.*\): ML job hunt\n {2}- job-search\/acme \(.*\): Acme ML role/);

  const parent = (await call("get_context", { name: "job-search" })).text;
  assert.match(parent, /Sub-contexts of job-search[^\n]*\n\n- job-search\/acme \(.*\): Acme ML role/);
  assert.doesNotMatch(parent, /Get the Acme offer/);

  const child = (await call("get_context", { name: "job-search/acme" })).text;
  assert.match(child, /Get the Acme offer/);
  assert.match(child, /sub-context of job-search/);
  assert.doesNotMatch(child, /Resume ready/);
});

test("the sub-context list is never saved into the parent file", async () => {
  await call("update_context", { name: "job-search", log: "Another entry." });
  const saved = await readFile(path.join(dir, "job-search.md"), "utf8");
  assert.match(saved, /Another entry\./);
  assert.doesNotMatch(saved, /Sub-contexts of|job-search\/acme/);
});

test("sub-contexts are exposed as resources", async () => {
  const { resources } = await client.listResources();
  assert.ok(resources.some((r) => r.uri === "context://job-search/acme"));
  const { contents } = await client.readResource({ uri: "context://job-search/acme" });
  assert.match(contents[0].text, /# Acme/);
  const parent = await client.readResource({ uri: "context://job-search" });
  assert.match(parent.contents[0].text, /- job-search\/acme /);
});

test("bad input comes back as a tool error, not a crash", async () => {
  assert.equal((await call("get_context", { name: "missing" })).isError, true);
  assert.equal((await call("update_context", { name: "../escape", create: true })).isError, true);
  assert.equal((await call("update_context", { name: "new-one" })).isError, true);
});

test("a missing contexts folder is explained, then made on the first create", async () => {
  const missing = path.join(dir, "not-yet");
  const other = new Client({ name: "test", version: "0.0.0" });
  await other.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, "server.js")],
      env: { ...process.env, CONTEXTS_DIR: missing, CONTEXT_GIT_SYNC: "" },
      stderr: "ignore",
    }),
  );
  try {
    const list = await other.callTool({ name: "list_contexts", arguments: {} });
    assert.match(list.content[0].text, /the folder doesn't exist/);
    const created = await other.callTool({
      name: "update_context",
      arguments: { name: "first", create: true },
    });
    assert.equal(Boolean(created.isError), false);
    assert.match(await readFile(path.join(missing, "first.md"), "utf8"), /# First/);
  } finally {
    await other.close();
  }
});
