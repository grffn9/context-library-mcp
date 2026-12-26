import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ContextStore } from "../src/contexts.js";
import { GitSync } from "../src/git.js";
import { updateContext } from "../src/update.js";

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
    assert.equal(await sync.commit(file, "Update acme context"), null);
    assert.equal(await sync.push(), null);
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
    await sync.commit(file, "Add private context");
    await sync.push();
    assert.equal(git(dir, "rev-parse", "HEAD"), before);
    assert.equal(git(dir, "status", "--porcelain"), "?? contexts/");
  }));

const open = (dir, options) => ({
  store: new ContextStore(dir),
  sync: new GitSync(dir, { enabled: true, codeRepo: tmpdir(), ...options }),
});
// Another machine changes acme.md and pushes it.
async function remoteEdit({ git, clone }, text) {
  const other = await clone("other");
  await writeFile(path.join(other, "acme.md"), text);
  git(other, "commit", "-q", "-am", "Remote edit");
  git(other, "push", "-q");
}

test("a pull can't run between an update's read and its save", () =>
  withRepo(async (repo) => {
    const { store, sync } = open(repo.dir);
    const reader = open(repo.dir, { pullIntervalMs: 0 });
    const real = store.updateLocked;
    let readWarning;
    store.updateLocked = async function (...args) {
      await remoteEdit(repo, "# Acme\n\nREMOTE\n");
      readWarning = await reader.sync.pullForRead((fn) => reader.store.withLock(fn, { waitMs: 50 }));
      return real.apply(this, args);
    };
    const { warning } = await updateContext(store, sync, "acme", { log: "Local." });
    assert.match(readWarning, /git pull skipped: Another update is still running/);
    assert.match(warning, /git push failed: .*rejected/); // the clash is reported, not overwritten
    assert.equal(repo.git(repo.dir, "show", "origin/main:acme.md"), "# Acme");
    assert.match(repo.git(path.join(repo.dir, "..", "remote.git"), "show", "main:acme.md"), /REMOTE/);
  }));

test("simultaneous updates are all committed and pushed", () =>
  withRepo(async ({ dir, git }) => {
    const servers = [open(dir), open(dir)];
    const results = await Promise.all(
      ["a", "b", "c", "d"].map((name, i) => {
        const { store, sync } = servers[i % 2];
        return updateContext(store, sync, name, { create: true, log: "Hi." });
      }),
    );
    for (const { warning } of results) assert.doesNotMatch(warning, /commit failed/);
    await servers[0].sync.push();
    assert.equal(git(dir, "status", "--porcelain"), "");
    assert.equal(git(dir, "rev-list", "--count", "origin/main"), "5");
  }));

test("repeating an update that changes nothing still pushes the commit before it", () =>
  withRepo(async ({ dir, git }) => {
    const { store, sync } = open(dir);
    const url = git(dir, "remote", "get-url", "origin");
    git(dir, "remote", "set-url", "origin", path.join(dir, "gone.git"));
    const change = { sections: { Goal: "Ship." } };
    assert.match((await updateContext(store, sync, "acme", change)).warning, /git push failed/);
    git(dir, "remote", "set-url", "origin", url);
    assert.equal((await updateContext(store, sync, "acme", change)).warning, "");
    assert.equal(git(dir, "rev-list", "--count", "origin/main..HEAD"), "0");
  }));

test("reads share a pull, and a failed pull keeps warning until one works", () =>
  withRepo(async (repo) => {
    await remoteEdit(repo, "# Acme\n\nREMOTE\n");
    const { store, sync } = open(repo.dir);
    const read = async () => {
      const warning = await sync.pullForRead((fn) => store.withLock(fn));
      return [warning, (await store.read("acme")).includes("REMOTE")];
    };
    assert.deepEqual(await Promise.all([read(), read()]), [
      [null, true],
      [null, true],
    ]);

    repo.git(repo.dir, "remote", "set-url", "origin", path.join(repo.dir, "gone.git"));
    sync.lastPull = 0;
    for (let i = 0; i < 2; i++) assert.match((await read())[0], /git pull failed/);
  }));

test("a file with unresolved merge conflicts is refused and left alone", () =>
  withRepo(async (repo) => {
    const { dir, git } = repo;
    await remoteEdit(repo, "# Theirs\n");
    await writeFile(path.join(dir, "acme.md"), "# Ours\n");
    git(dir, "commit", "-q", "-am", "Ours");
    assert.throws(() => git(dir, "-c", "pull.rebase=false", "pull", "-q"));
    const before = await readFile(path.join(dir, "acme.md"), "utf8");
    assert.match(before, /<<<<<<</);
    const { store, sync } = open(dir);
    await assert.rejects(
      updateContext(store, sync, "acme", { log: "x" }),
      /merge conflicts that aren't resolved/,
    );
    assert.equal(await readFile(path.join(dir, "acme.md"), "utf8"), before);
    assert.match(git(dir, "status", "--porcelain"), /^UU acme\.md$/m);
  }));

test("a GIT_DIR inherited from a git hook doesn't redirect sync", () =>
  withRepo(async ({ dir, git, clone }) => {
    const elsewhere = await clone("elsewhere");
    const { store, sync } = open(dir);
    process.env.GIT_DIR = path.join(elsewhere, ".git");
    try {
      assert.equal((await updateContext(store, sync, "acme", { log: "x" })).warning, "");
    } finally {
      delete process.env.GIT_DIR;
    }
    assert.equal(git(dir, "log", "-1", "--format=%s"), "Update acme context");
    assert.equal(git(elsewhere, "log", "-1", "--format=%s"), "Start");
  }));

test("sync on a missing folder still creates the context, with the warning", () =>
  withRepo(async ({ dir }) => {
    const { store, sync } = open(path.join(dir, "..", "new"));
    const { warning, created } = await updateContext(store, sync, "first", { create: true });
    assert.equal(created, true);
    assert.match(warning, /doesn't exist; clone your contexts repo there/);
  }));
