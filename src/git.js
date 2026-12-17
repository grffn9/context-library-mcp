// Optional git sync, so the same contexts follow you across machines.
// Failures never fail a tool call: the file is still saved, and the caller gets a warning.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);
const firstLine = (err) =>
  String(err.stderr || err.message)
    .trim()
    .split(/\r?\n/)[0];

export class GitSync {
  constructor(dir, { enabled = false, pullIntervalMs = 60_000 } = {}) {
    this.dir = dir;
    this.enabled = enabled;
    this.pullIntervalMs = pullIntervalMs;
    this.lastPull = 0;
  }

  git(...args) {
    return run("git", args, {
      cwd: this.dir,
      timeout: 30_000,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, // never hang waiting for a password
    });
  }

  // Pull at most once per interval; returns a warning string or null.
  async pull({ force = false } = {}) {
    if (!this.enabled) return null;
    if (!force && Date.now() - this.lastPull < this.pullIntervalMs) return null;
    this.lastPull = Date.now();
    if (!existsSync(this.dir)) {
      return `git sync is on, but ${this.dir} doesn't exist; clone your contexts repo there`;
    }
    try {
      await this.git("pull", "--ff-only", "--quiet");
      return null;
    } catch (err) {
      return `git pull failed: ${firstLine(err)}`;
    }
  }

  async commitAndPush(file, message) {
    if (!this.enabled) return null;
    try {
      await this.git("add", "--", file);
      await this.git("commit", "--quiet", "-m", message, "--", file);
    } catch (err) {
      return `git commit failed: ${firstLine(err)} (the file was saved locally)`;
    }
    try {
      await this.git("push", "--quiet");
      return null;
    } catch (err) {
      return `git push failed: ${firstLine(err)} (committed locally; push it later)`;
    }
  }
}
