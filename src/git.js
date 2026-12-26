// Optional git sync, so the same contexts follow you across machines.
// Failures never fail a tool call: the file is still saved, and the caller gets a warning.

import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);
// The first line that says what went wrong, after git's "To <url>" and hints.
const firstLine = (err) => {
  const lines = String(err.stderr || err.message)
    .trim()
    .split(/\r?\n/);
  return (lines.find((l) => !/^(To |From |hint:|warning:)/.test(l)) ?? lines[0]).trim();
};

// Variables that point git at a repo other than the folder it runs in. Git sets them for hooks.
const REPO_VARS =
  /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|PREFIX|NAMESPACE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i;
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !REPO_VARS.test(k)));

export class GitSync {
  constructor(dir, { enabled = false, pullIntervalMs = 60_000, codeRepo = null } = {}) {
    this.dir = dir;
    this.enabled = enabled;
    this.pullIntervalMs = pullIntervalMs;
    this.lastPull = 0; // when the last pull finished
    this.lastWarning = null; // and what it reported
    this.reading = null; // the pull that reads are waiting for
    this.codeRepo = codeRepo; // this server's own checkout, which sync must never touch
  }

  // A warning if git would act on the server's own repo, as it does from a plain folder inside it.
  async wrongRepo() {
    if (!this.codeRepo) return null;
    try {
      const { stdout } = await this.git("rev-parse", "--show-toplevel");
      const same = realpathSync.native(stdout.trim()) === realpathSync.native(this.codeRepo);
      return same
        ? `git sync skipped: ${this.dir} is not its own git repo, so git would use the server's code repo`
        : null;
    } catch {
      return null; // not a git repo at all: the git command that follows reports it
    }
  }

  git(...args) {
    return run("git", args, {
      cwd: this.dir,
      timeout: 30_000,
      windowsHide: true,
      env: { ...cleanEnv(), GIT_TERMINAL_PROMPT: "0" }, // never hang waiting for a password
    });
  }

  // Pull at most once per interval; returns a warning string or null. Within the interval, a failed
  // pull's warning is repeated, since what's on disk may still be out of date.
  // Call it with the store's lock held: a pull rewrites the files that updates read and save.
  async pull({ force = false } = {}) {
    if (!this.enabled) return null;
    if (!force && this.fresh()) return this.lastWarning;
    this.lastWarning = await this.pullNow();
    this.lastPull = Date.now();
    return this.lastWarning;
  }

  fresh() {
    return Date.now() - this.lastPull < this.pullIntervalMs;
  }

  async pullNow() {
    if (!existsSync(this.dir)) {
      return `git sync is on, but ${this.dir} doesn't exist; clone your contexts repo there`;
    }
    const wrong = await this.wrongRepo();
    if (wrong) return wrong;
    try {
      await this.git("pull", "--ff-only", "--quiet");
      return null;
    } catch (err) {
      return `git pull failed: ${firstLine(err)}`;
    }
  }

  // The pull before a read. Reads that arrive together share one. withLock runs a function while no
  // update is running; if an update holds the lock for too long, the read goes ahead with a warning.
  async pullForRead(withLock) {
    if (!this.enabled) return null;
    if (this.fresh()) return this.lastWarning;
    if (!existsSync(this.dir)) return this.pullNow(); // taking the lock would make the folder
    this.reading ??= withLock(() => this.pull())
      .catch((err) => `git pull skipped: ${err.message}`)
      .finally(() => {
        this.reading = null;
      });
    return this.reading;
  }

  // Whether git has the file down as conflicted. Saving and adding it would mark it resolved.
  async conflicted(file) {
    if (!this.enabled || (await this.wrongRepo())) return false;
    try {
      return Boolean((await this.git("ls-files", "--unmerged", "--", file)).stdout.trim());
    } catch {
      return false; // not a git repo: the pull before it gave the warning
    }
  }

  // Commit one file, if it changed. Returns a warning string or null. Call it with the lock held.
  async commit(file, message) {
    if (!this.enabled || (await this.wrongRepo())) return null; // the pull before it gave the warning
    try {
      await this.git("add", "--", file);
      const changed = await this.git("diff", "--cached", "--quiet", "--", file).then(
        () => false,
        (err) => {
          if (err.code === 1) return true;
          throw err;
        },
      );
      if (changed) await this.git("commit", "--quiet", "-m", message, "--", file);
      return null;
    } catch (err) {
      return `git commit failed: ${firstLine(err)} (the file was saved locally)`;
    }
  }

  // Push whatever is committed, including earlier commits that couldn't be pushed.
  async push() {
    if (!this.enabled || (await this.wrongRepo())) return null;
    try {
      await this.git("push", "--quiet");
      return null;
    } catch (err) {
      return `git push failed: ${firstLine(err)} (committed locally; push it later)`;
    }
  }
}
