// Context files: one markdown file per area of work, with optional YAML frontmatter
// (`description`, `updated`) and `## ` sections. Updates replace whole sections or
// append a dated line to the Log, so a model never has to rewrite the whole file.
//
// Contexts nest: "acme/big-client" is a sub-context of "acme", saved as acme/big-client.md
// next to acme.md. Nesting is only in the names and folders; files don't list their sub-contexts.

import { randomUUID } from "node:crypto";
import { readdir, readFile, writeFile, mkdir, rename, rm, stat, utimes } from "node:fs/promises";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parse as parseYaml, parseDocument } from "yaml";

const NAME_PART = /^[a-z0-9]+(?:-[a-z0-9]+)*$/; // one folder or file name within a context's name
const FRONTMATTER = /^---\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/; // the block may be empty
const HEADING = /^ {0,3}(#{1,2})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/; // level 1 or 2; "C#" keeps its #
const FENCE_OPEN = /^\s*(?:(`{3,})[^`]*|(~{3,}).*)$/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})[ \t]*$/;
const LOCK_WAIT_MS = 45_000; // with git sync, the update ahead may be waiting on the network
const LOCK_STALE_MS = 30_000; // a running update touches its lock, so an older one was left by a crash
const LOCK_TOUCH_MS = 5_000;

export const DEFAULT_TEMPLATE = `## Goal

What this area is for, and what success looks like.

## Current state

Where things stand right now. Rewrite this section as things change.

## Decisions

- What was decided, and why.

## People and links

- Who's involved, and where things live.

## Open questions

- What's still undecided.

## Next steps

- What happens next.

## Log
`;

export function validateName(name) {
  const n = String(name ?? "").trim();
  if (!n.split("/").every((part) => NAME_PART.test(part))) {
    throw new Error(
      `Invalid context name "${name}": use lowercase kebab-case, such as job-search, ` +
        "or parent/child for a sub-context, such as job-search/acme.",
    );
  }
  return n;
}

// "acme/big-client" -> "acme"; null for a top-level context.
export function parentName(name) {
  const slash = name.lastIndexOf("/");
  return slash === -1 ? null : name.slice(0, slash);
}

// Order by each part of the name, so sub-contexts come right after their parent.
function compareNames(a, b) {
  const [as, bs] = [a.split("/"), b.split("/")];
  for (let i = 0; i < Math.min(as.length, bs.length); i++) {
    const order = as[i].localeCompare(bs[i]);
    if (order) return order;
  }
  return as.length - bs.length;
}

export function today(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function titleFromName(name) {
  return name
    .split("/")
    .at(-1)
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

export function splitFrontmatter(raw) {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw; // drop a byte-order mark
  const m = text.match(FRONTMATTER);
  if (!m) return { meta: {}, block: "", body: text };
  const block = m[1] ?? "";
  const meta = parseYaml(block) ?? (block.trim() ? null : {});
  // Text between two "---" rules isn't frontmatter, so it stays in the body. That includes "#"
  // lines on their own, which YAML would read as comments.
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
    return { meta: {}, block: "", body: text };
  }
  return { meta, block, body: text.slice(m[0].length) };
}

// Sets keys in a frontmatter block. The failsafe schema reads every value as plain text, so values
// that aren't being set are written back as they were: 1.10 doesn't become 1.1, or 007 become 7.
function setFrontmatter(block, values) {
  const doc = parseDocument(block, { schema: "failsafe" });
  for (const [key, value] of Object.entries(values)) doc.set(key, value);
  return doc.toString({ lineWidth: 0 }).trimEnd();
}

export function joinFrontmatter(block, body) {
  return `${block.trim() ? `---\n${block}\n---\n\n` : ""}${body.trim()}\n`;
}

// The line that closes a code fence opened on line `start`, or -1 if nothing does.
function fenceEnd(lines, start, mark) {
  for (let i = start + 1; i < lines.length; i++) {
    const close = lines[i].match(FENCE_CLOSE)?.[1];
    if (close && close[0] === mark[0] && close.length >= mark.length) return i;
  }
  return -1;
}

// Level-1 and level-2 headings outside code fences, and the first fence that is never closed.
// Lines after an unclosed fence are read as text: missing a heading there would make the section
// before it look longer, and replacing that section would delete the ones after it.
function scan(lines) {
  const headings = [];
  const fences = [];
  let unclosed = null;
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(FENCE_OPEN);
    const mark = open && (open[1] ?? open[2]);
    const end = mark ? fenceEnd(lines, i, mark) : -1;
    if (end !== -1) {
      fences.push({ start: i, end, mark });
      i = end;
      continue;
    }
    if (mark) unclosed ??= { mark, start: i };
    const m = lines[i].match(HEADING);
    if (m) headings.push({ level: m[1].length, heading: m[2].trim(), start: i });
  }
  return { headings, fences, unclosed };
}

// Level-2 sections, each with the line range it covers: up to the next level-1 or level-2 heading.
function parseSections(body) {
  const lines = body.split(/\r?\n/);
  const { headings, fences, unclosed } = scan(lines);
  const sections = headings
    .map((h, i) => ({ ...h, end: headings[i + 1]?.start ?? lines.length }))
    .filter((h) => h.level === 2);
  return { lines, sections, headings, fences, unclosed };
}

// A heading that a code block in this section probably hides by mistake: the block's own closing
// fence is missing, so it runs on to a fence in a later section. The signs are a hidden heading
// followed by another opening fence, or by a fence that is left over with nothing to close it.
function hiddenHeading({ lines, fences, unclosed }, section) {
  for (const { start, end, mark } of fences) {
    if (start < section.start || start >= section.end) continue;
    const at = lines.findIndex((line, i) => i > start && i < end && HEADING.test(line));
    if (at === -1) continue;
    const reopened = lines.slice(at + 1, end).some((line) => {
      const open = line.match(FENCE_OPEN);
      return open && !FENCE_CLOSE.test(line) && (open[1] ?? open[2]).startsWith(mark);
    });
    if (reopened || unclosed?.start > end) return lines[at].match(HEADING)[2].trim();
  }
  return null;
}

// A section's new text, checked so that saving it can't change where other sections start or end.
function sectionLines(name, content) {
  if (typeof content !== "string") throw new Error(`Section "${name}" must be text.`);
  const text = content.trim();
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  const { headings, unclosed } = scan(lines);
  if (headings.length) {
    throw new Error(
      `Section "${name}" contains the heading "${headings[0].heading}". Pass each "## " section ` +
        'separately, without its heading line, and use "### " for headings inside a section.',
    );
  }
  return unclosed ? [...lines, unclosed.mark] : lines;
}

const findSection = (sections, heading) =>
  sections.find((s) => s.heading.toLowerCase() === heading.trim().toLowerCase());

// Replace a section's body, or add the section before the Log (or at the end).
export function setSection(body, heading, content) {
  const name = String(heading)
    .trim()
    .replace(/^##[ \t]+/, "")
    .replace(/[ \t]+#+$/, "") // read back, "Notes ##" is "Notes"
    .trim();
  if (!name) throw new Error("Section headings can't be empty.");
  if (/[\r\n]/.test(name)) throw new Error("Section headings must be one line.");
  const parsed = parseSections(body);
  const { lines, sections, headings } = parsed;
  const found = findSection(sections, name);
  const text = sectionLines(name, content);
  const block = [`## ${found ? found.heading : name}`, "", ...(text.length ? [...text, ""] : [])];
  const expected = headings.map((h) => `${h.level} ${h.heading}`);
  const holder = parsed.unclosed && sections.findLast((s) => s.start < parsed.unclosed.start);
  if (found) {
    const hidden = hiddenHeading(parsed, found);
    if (hidden) {
      throw new Error(
        `Section "${found.heading}" has a code block that is never closed, so replacing it would also ` +
          `delete "${hidden}". Close the code block in the file, then try again. Nothing was saved.`,
      );
    }
    lines.splice(found.start, found.end - found.start, ...block);
  } else {
    const log = findSection(sections, "log");
    expected.splice(log ? headings.findIndex((h) => h.start === log.start) : expected.length, 0, `2 ${name}`);
    if (log) lines.splice(log.start, 0, ...block);
    else lines.push("", ...block);
  }
  const result = lines.join("\n");
  // A fence in the new text can pair with an unclosed one elsewhere and hide the headings between them.
  const after = scan(result.split("\n")).headings.map((h) => `${h.level} ${h.heading}`);
  if (after.join("\n") !== expected.join("\n")) {
    throw new Error(
      `Can't save section "${name}": a code block${holder ? ` in "${holder.heading}"` : ""} is never closed, ` +
        "and this text would make it hide other sections. Fix that one first. Nothing was saved.",
    );
  }
  return result;
}

// Append "- <date>: <entry>" to the Log section, creating it if needed.
export function appendLog(body, entry, date) {
  const text = String(entry ?? "")
    .trim()
    .replace(/\s*\r?\n\s*/g, " ");
  if (!text) return body;
  let parsed = parseSections(body);
  if (!findSection(parsed.sections, "log")) parsed = parseSections(`${body.trimEnd()}\n\n## Log\n`);
  const { lines, sections } = parsed;
  const log = findSection(sections, "log");
  let end = log.end;
  while (end > log.start + 1 && lines[end - 1].trim() === "") end--;
  const item = `- ${date}: ${text}`;
  lines.splice(end, 0, ...(end === log.start + 1 ? ["", item] : [item]));
  return lines.join("\n");
}

export function applyUpdate(raw, { sections = {}, log, description, date = today() } = {}) {
  if (!sections || typeof sections !== "object" || Array.isArray(sections)) {
    throw new Error('sections must be an object such as {"Current state": "..."}.');
  }
  const { block, body: original } = splitFrontmatter(raw);
  let body = original.replace(/\r\n/g, "\n");
  for (const [heading, content] of Object.entries(sections)) body = setSection(body, heading, content);
  if (log) body = appendLog(body, log, date);
  const values = {};
  if (description && String(description).trim()) values.description = String(description).trim();
  values.updated = date;
  return joinFrontmatter(setFrontmatter(block, values), body);
}

const isStale = async (lock) => {
  const held = await stat(lock).catch(() => null);
  return Boolean(held) && Date.now() - held.mtimeMs > LOCK_STALE_MS;
};

// Remove a crashed update's lock. Only one waiter may do it, and it looks again first: otherwise a
// second waiter could delete the new lock that the first one has just taken.
async function clearStale(lock) {
  const guard = `${lock}.clearing`;
  try {
    await writeFile(guard, "", { flag: "wx" });
  } catch {
    if (await isStale(guard)) await rm(guard, { force: true });
    return;
  }
  try {
    if (await isStale(lock)) await rm(lock, { force: true, maxRetries: 5 });
  } finally {
    await rm(guard, { force: true, maxRetries: 5 });
  }
}

export class ContextStore {
  constructor(dir) {
    this.dir = path.resolve(dir);
  }

  file(name) {
    const parts = validateName(name).split("/");
    // A linked folder could lead outside the contexts folder, so nothing is read or written through one.
    let folder = this.dir;
    for (const part of parts.slice(0, -1)) {
      folder = path.join(folder, part);
      if (lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`Can't use context "${name}": the folder "${part}" is a link.`);
      }
    }
    const file = `${path.join(this.dir, ...parts)}.md`;
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Can't use context "${name}": its file is a link.`);
    }
    return file;
  }

  // Whether a context's file exists. Windows and macOS find Job-Search.md when asked for
  // job-search.md, but list() skips it and Linux wouldn't find it, so that is an error everywhere.
  exists(name) {
    const file = this.file(name);
    if (!existsSync(file)) return false;
    const wanted = `${validateName(name)}.md`;
    const actual = path
      .relative(realpathSync.native(this.dir), realpathSync.native(file))
      .split(path.sep)
      .join("/");
    if (actual !== wanted && actual.toLowerCase() === wanted) {
      throw new Error(`Can't use context "${name}": its file is ${actual}. Rename it to ${wanted} first.`);
    }
    return true;
  }

  // Names of every context in a folder and its subfolders. Files and folders whose name
  // isn't lowercase kebab-case (_template.md, README.md, drafts) are skipped.
  async names(dir = this.dir, prefix = "") {
    if (!existsSync(dir)) return [];
    const out = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.isDirectory() && NAME_PART.test(e.name)) {
        out.push(...(await this.names(path.join(dir, e.name), `${prefix}${e.name}/`)));
      } else if (e.isFile() && e.name.endsWith(".md") && NAME_PART.test(e.name.slice(0, -3))) {
        out.push(`${prefix}${e.name.slice(0, -3)}`);
      }
    }
    return out.sort(compareNames);
  }

  async list(names) {
    const out = [];
    for (const name of names ?? (await this.names())) {
      try {
        const { meta } = splitFrontmatter(await readFile(this.file(name), "utf8"));
        out.push({
          name,
          description: meta.description ? String(meta.description) : undefined,
          updated: meta.updated ? String(meta.updated) : undefined,
        });
      } catch (err) {
        out.push({ name, error: `unreadable frontmatter: ${err.message}` });
      }
    }
    return out;
  }

  // Sub-contexts at any depth below a context.
  async children(name) {
    const prefix = `${validateName(name)}/`;
    return this.list((await this.names()).filter((n) => n.startsWith(prefix)));
  }

  // The error for a missing context, naming any sub-context that was probably meant.
  async notFound(name, otherwise) {
    const matches = (await this.names()).filter((n) => n.endsWith(`/${validateName(name)}`));
    return new Error(
      `No context named "${name}". ${matches.length ? `Did you mean ${matches.join(" or ")}?` : otherwise}`,
    );
  }

  async read(name) {
    if (!this.exists(name)) throw await this.notFound(name, "Call list_contexts to see the names.");
    return readFile(this.file(name), "utf8");
  }

  async template() {
    const custom = path.join(this.dir, "_template.md");
    return existsSync(custom) ? readFile(custom, "utf8") : DEFAULT_TEMPLATE;
  }

  // Run fn while no other update is running, in this process or in another tool's server.
  async withLock(fn, { waitMs = LOCK_WAIT_MS } = {}) {
    const lock = path.join(this.dir, ".update.lock");
    const owner = randomUUID();
    await mkdir(this.dir, { recursive: true });
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        await writeFile(lock, owner, { flag: "wx" });
        break;
      } catch (err) {
        // Windows reports EPERM or EBUSY while another process is deleting the lock.
        if (!["EEXIST", "EPERM", "EBUSY"].includes(err.code)) throw err;
        if (await isStale(lock)) await clearStale(lock);
        else if (Date.now() > deadline) {
          throw new Error(`Another update is still running (${lock}). Nothing was saved; try again.`, {
            cause: err,
          });
        }
        await sleep(10 + Math.random() * 20);
      }
    }
    const touch = setInterval(() => {
      const now = new Date();
      utimes(lock, now, now).catch(() => {});
    }, LOCK_TOUCH_MS);
    touch.unref();
    try {
      return await fn();
    } finally {
      clearInterval(touch);
      // If this process was suspended for long enough, the lock may be someone else's by now.
      const current = await readFile(lock, "utf8").catch(() => null);
      if (current === owner) await rm(lock, { force: true, maxRetries: 5 });
    }
  }

  async update(name, options = {}) {
    await this.checkBeforeLock(name, options);
    return this.withLock(() => this.updateLocked(name, options));
  }

  // Taking the lock makes the contexts folder, so a mistyped name mustn't get that far.
  async checkBeforeLock(name, { create = false } = {}) {
    validateName(name);
    if (!create && !existsSync(this.dir)) throw await this.notFound(name, "Pass create: true to start one.");
  }

  // The update itself, for a caller that already holds the lock.
  async updateLocked(name, { create = false, title, ...changes }) {
    const file = this.file(name);
    const exists = this.exists(name);
    let raw;
    if (exists) raw = await readFile(file, "utf8");
    else if (create) {
      const parent = parentName(validateName(name));
      if (parent && !this.exists(parent)) {
        throw new Error(`No context named "${parent}" to put "${name}" under. Create "${parent}" first.`);
      }
      const { block, body } = splitFrontmatter(await this.template());
      const heading = String(title ?? "").trim() || titleFromName(validateName(name));
      raw = joinFrontmatter(block, `# ${heading}\n\n${body.trimStart()}`);
    } else throw await this.notFound(name, "Pass create: true to start one.");

    const next = applyUpdate(raw, changes);
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`; // write then rename, so a crash never leaves half a file
    await writeFile(tmp, next, "utf8");
    await rename(tmp, file);
    return { name: validateName(name), file, created: !exists, text: next };
  }
}
