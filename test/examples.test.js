// The example contexts in examples/contexts are what new users copy, so they must load cleanly.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ContextStore } from "../src/contexts.js";

const examples = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "examples", "contexts");
const store = new ContextStore(examples);

test("every example context has a description and an updated date", async () => {
  const items = await store.list();
  assert.deepEqual(
    items.map((c) => c.name),
    ["job-search", "seedling", "seedling/beta-testers"],
  );
  for (const c of items) {
    assert.equal(c.error, undefined, c.name);
    assert.ok(c.description, `${c.name} has no description`);
    assert.match(c.updated ?? "", /^\d{4}-\d\d-\d\d$/, `${c.name} has no updated date`);
  }
});

test("the example sub-context sits under its parent", async () => {
  assert.deepEqual(
    (await store.children("seedling")).map((c) => c.name),
    ["seedling/beta-testers"],
  );
  assert.match(await store.read("seedling"), /## Log\r?\n/);
});
