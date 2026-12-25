import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

// A bare "remote", and a clone of it with one commit pushed.
async function withRepo(fn) {
  const root = await mkdtemp(path.join(tmpdir(), "ctx-git-"));
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const clone = async (name) => {
    git(root, "clone", "-q", "remote.git", name);
    const dir = path.join(root, name);
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "user.email", "test@example.com");
    return dir;
  };
  try {
    git(root, "init", "-q", "--bare", "-b", "main", "remote.git");
    const dir = await clone("one");
    await writeFile(path.join(dir, "acme.md"), "# Acme\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "Start");
    git(dir, "push", "-q", "-u", "origin", "HEAD:main");
    await fn({ dir, git, clone });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

test("an update is committed and pushed, and another clone pulls it", () =>
  withRepo(async ({ dir, git, clone }) => {
    const other = await clone("two");
    const file = path.join(dir, "acme.md");
    await writeFile(file, "# Acme\n\nNew.\n");
    const sync = new GitSync(dir, { enabled: true, codeRepo: tmpdir() });
    assert.equal(await sync.commitAndPush(file, "Update acme context"), null);
    assert.equal(git(dir, "log", "-1", "--format=%s", "origin/main"), "Update acme context");

    assert.equal(await new GitSync(other, { enabled: true }).pull(), null);
    assert.match(await readFile(path.join(other, "acme.md"), "utf8"), /New\./);
  }));

test("a plain folder inside the server's own repo is never synced", () =>
  withRepo(async ({ dir, git }) => {
    const contexts = path.join(dir, "contexts");
    await mkdir(contexts);
    const file = path.join(contexts, "private.md");
    await writeFile(file, "# Private\n");
    const before = git(dir, "rev-parse", "HEAD");
    const sync = new GitSync(contexts, { enabled: true, codeRepo: dir });
    assert.match(await sync.pull({ force: true }), /git sync skipped/);
    await sync.commitAndPush(file, "Add private context");
    assert.equal(git(dir, "rev-parse", "HEAD"), before);
    assert.equal(git(dir, "status", "--porcelain"), "?? contexts/");
  }));
