import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import path from "node:path";
import { GitSync } from "../src/git.js";

const missing = path.join(tmpdir(), `ctx-missing-${process.pid}-${Date.now()}`);

test("sync does nothing when it's off", async () => {
  const sync = new GitSync(missing);
  assert.equal(await sync.pull({ force: true }), null);
});

test("sync on a missing folder warns instead of running git", async () => {
  const sync = new GitSync(missing, { enabled: true });
  assert.match(await sync.pull({ force: true }), /doesn't exist; clone your contexts repo there/);
});
