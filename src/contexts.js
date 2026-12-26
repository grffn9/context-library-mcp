// Context files: one markdown file per area of work, with optional YAML frontmatter
// (`description`, `updated`) and `## ` sections. Updates replace whole sections or
// append a dated line to the Log, so a model never has to rewrite the whole file.
//
// Contexts nest: "acme/big-client" is a sub-context of "acme", saved as acme/big-client.md
// next to acme.md. Nesting is only in the names and folders; files don't list their sub-contexts.

import { randomUUID } from "node:crypto";
import { open, readdir, readFile, writeFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const NAME_PART = /^[a-z0-9]+(?:-[a-z0-9]+)*$/; // one folder or file name within a context's name
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const HEADING = /^ {0,3}(#{1,2})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/; // level 1 or 2; "C#" keeps its #
const FENCE_OPEN = /^\s*(?:(`{3,})[^`]*|(~{3,}).*)$/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})[ \t]*$/;
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000; // an update takes milliseconds, so an older lock was left by a crash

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
  if (!m) return { meta: {}, body: text };
  const meta = parseYaml(m[1]) ?? {};
  // Text between two "---" rules isn't frontmatter, so it stays in the body.
  if (typeof meta !== "object" || Array.isArray(meta)) return { meta: {}, body: text };
  return { meta, body: text.slice(m[0].length) };
}

export function joinFrontmatter(meta, body) {
  const clean = Object.fromEntries(
    Object.entries(meta).filter(([, v]) => v !== undefined && v !== null && v !== ""),
  );
  const head = Object.keys(clean).length ? `---\n${stringifyYaml(clean).trimEnd()}\n---\n\n` : "";
  return `${head}${body.trim()}\n`;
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
  let unclosed = null;
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(FENCE_OPEN);
    const mark = open && (open[1] ?? open[2]);
    const end = mark ? fenceEnd(lines, i, mark) : -1;
    if (end !== -1) {
      i = end;
      continue;
    }
    if (mark) unclosed ??= mark;
    const m = lines[i].match(HEADING);
    if (m) headings.push({ level: m[1].length, heading: m[2].trim(), start: i });
  }
  return { headings, unclosed };
}

// Level-2 sections, each with the line range it covers: up to the next level-1 or level-2 heading.
function parseSections(body) {
  const lines = body.split(/\r?\n/);
  const { headings } = scan(lines);
  const sections = headings
    .map((h, i) => ({ ...h, end: headings[i + 1]?.start ?? lines.length }))
    .filter((h) => h.level === 2);
  return { lines, sections };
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
  return unclosed ? [...lines, unclosed] : lines;
}

const findSection = (sections, heading) =>
  sections.find((s) => s.heading.toLowerCase() === heading.trim().toLowerCase());

// Replace a section's body, or add the section before the Log (or at the end).
export function setSection(body, heading, content) {
  const name = String(heading)
    .replace(/^\s*##[ \t]+/, "")
    .trim();
  if (!name) throw new Error("Section headings can't be empty.");
  const { lines, sections } = parseSections(body);
  const found = findSection(sections, name);
  const text = sectionLines(name, content);
  const block = [`## ${found ? found.heading : name}`, "", ...(text.length ? [...text, ""] : [])];
  if (found) {
    lines.splice(found.start, found.end - found.start, ...block);
  } else {
    const log = findSection(sections, "log");
    if (log) lines.splice(log.start, 0, ...block);
    else lines.push("", ...block);
  }
  return lines.join("\n");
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
  const { meta, body: original } = splitFrontmatter(raw);
  let body = original;
  for (const [heading, content] of Object.entries(sections)) body = setSection(body, heading, content);
  if (log) body = appendLog(body, log, date);
  if (description && String(description).trim()) meta.description = String(description).trim();
  meta.updated = date;
  return joinFrontmatter(meta, body);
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
    const file = this.file(name);
    if (!existsSync(file)) throw await this.notFound(name, "Call list_contexts to see the names.");
    return readFile(file, "utf8");
  }

  async template() {
    const custom = path.join(this.dir, "_template.md");
    return existsSync(custom) ? readFile(custom, "utf8") : DEFAULT_TEMPLATE;
  }

  // Run fn while no other update is running, in this process or in another tool's server.
  async withLock(fn) {
    const lock = path.join(this.dir, ".update.lock");
    await mkdir(this.dir, { recursive: true });
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        await (await open(lock, "wx")).close();
        break;
      } catch (err) {
        // Windows reports EPERM or EBUSY while another process is deleting the lock.
        if (!["EEXIST", "EPERM", "EBUSY"].includes(err.code)) throw err;
        const held = await stat(lock).catch(() => null);
        if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) await rm(lock, { force: true });
        else if (Date.now() > deadline) {
          throw new Error(`Another update is still running (${lock}). Nothing was saved; try again.`, {
            cause: err,
          });
        } else await sleep(10 + Math.random() * 20);
      }
    }
    try {
      return await fn();
    } finally {
      await rm(lock, { force: true, maxRetries: 5 });
    }
  }

  async update(name, options = {}) {
    if (!options.create && !existsSync(this.file(name))) {
      throw await this.notFound(name, "Pass create: true to start one.");
    }
    return this.withLock(() => this.updateLocked(name, options));
  }

  async updateLocked(name, { create = false, title, ...changes }) {
    const file = this.file(name);
    const exists = existsSync(file);
    let raw;
    if (exists) raw = await readFile(file, "utf8");
    else if (create) {
      const parent = parentName(validateName(name));
      if (parent && !existsSync(this.file(parent))) {
        throw new Error(`No context named "${parent}" to put "${name}" under. Create "${parent}" first.`);
      }
      raw = `# ${String(title ?? "").trim() || titleFromName(validateName(name))}\n\n${await this.template()}`;
    } else throw await this.notFound(name, "Pass create: true to start one.");

    const next = applyUpdate(raw, changes);
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`; // write then rename, so a crash never leaves half a file
    await writeFile(tmp, next, "utf8");
    await rename(tmp, file);
    return { name: validateName(name), file, created: !exists, text: next };
  }
}
