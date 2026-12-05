// Context files: one markdown file per area of work, with optional YAML frontmatter
// (`description`, `updated`) and `## ` sections. Updates replace whole sections or
// append a dated line to the Log, so a model never has to rewrite the whole file.

import { readdir, readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const H2 = /^##[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE = /^\s*(```|~~~)/;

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
  if (!NAME_PATTERN.test(n)) {
    throw new Error(`Invalid context name "${name}": use lowercase kebab-case, such as job-search.`);
  }
  return n;
}

export function today(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function titleFromName(name) {
  return name
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

export function splitFrontmatter(raw) {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw; // drop a byte-order mark
  const m = text.match(FRONTMATTER);
  if (!m) return { meta: {}, body: text };
  const meta = parseYaml(m[1]);
  return {
    meta: meta && typeof meta === "object" && !Array.isArray(meta) ? meta : {},
    body: text.slice(m[0].length),
  };
}

export function joinFrontmatter(meta, body) {
  const clean = Object.fromEntries(
    Object.entries(meta).filter(([, v]) => v !== undefined && v !== null && v !== ""),
  );
  const head = Object.keys(clean).length ? `---\n${stringifyYaml(clean).trimEnd()}\n---\n\n` : "";
  return `${head}${body.trim()}\n`;
}

// Level-2 headings outside code fences, each with the line range it covers.
function parseSections(body) {
  const lines = body.split(/\r?\n/);
  const sections = [];
  let inFence = false;
  lines.forEach((line, i) => {
    if (FENCE.test(line)) inFence = !inFence;
    const m = !inFence && line.match(H2);
    if (m) {
      if (sections.length) sections.at(-1).end = i;
      sections.push({ heading: m[1].trim(), start: i, end: lines.length });
    }
  });
  return { lines, sections };
}

const findSection = (sections, heading) =>
  sections.find((s) => s.heading.toLowerCase() === heading.trim().toLowerCase());

// Replace a section's body, or add the section before the Log (or at the end).
export function setSection(body, heading, content) {
  const name = String(heading).trim();
  if (!name) throw new Error("Section headings can't be empty.");
  const { lines, sections } = parseSections(body);
  const found = findSection(sections, name);
  const text = String(content ?? "").trim();
  const block = [`## ${found ? found.heading : name}`, "", ...(text ? [...text.split(/\r?\n/), ""] : [])];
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
    return path.join(this.dir, `${validateName(name)}.md`);
  }

  // Files whose name isn't lowercase kebab-case (_template.md, README.md, drafts) are skipped.
  async list() {
    if (!existsSync(this.dir)) return [];
    const entries = await readdir(this.dir, { withFileTypes: true });
    const out = [];
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".md")) continue;
      const name = e.name.slice(0, -3);
      if (!NAME_PATTERN.test(name)) continue;
      try {
        const { meta } = splitFrontmatter(await readFile(path.join(this.dir, e.name), "utf8"));
        out.push({
          name,
          description: meta.description ? String(meta.description) : undefined,
          updated: meta.updated ? String(meta.updated) : undefined,
        });
      } catch (err) {
        out.push({ name, error: `unreadable frontmatter: ${err.message}` });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async read(name) {
    const file = this.file(name);
    if (!existsSync(file)) {
      throw new Error(`No context named "${name}". Call list_contexts to see the names.`);
    }
    return readFile(file, "utf8");
  }

  async template() {
    const custom = path.join(this.dir, "_template.md");
    return existsSync(custom) ? readFile(custom, "utf8") : DEFAULT_TEMPLATE;
  }

  async update(name, { create = false, title, ...changes } = {}) {
    const file = this.file(name);
    const exists = existsSync(file);
    let raw;
    if (exists) raw = await readFile(file, "utf8");
    else if (create)
      raw = `# ${String(title ?? "").trim() || titleFromName(name)}\n\n${await this.template()}`;
    else throw new Error(`No context named "${name}". Pass create: true to start one.`);

    const next = applyUpdate(raw, changes);
    await mkdir(this.dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`; // write then rename, so a crash never leaves half a file
    await writeFile(tmp, next, "utf8");
    await rename(tmp, file);
    return { file, created: !exists, text: next };
  }
}
