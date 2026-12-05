import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyUpdate, ContextStore, validateName, splitFrontmatter } from "../src/contexts.js";

const DOC = `---
description: Old summary
updated: 2026-01-01
---

# Job Search

## Goal

Land an ML role.

## Current state

Applied to 3 places.

## Log

- 2026-01-01: Started.
`;

test("validateName accepts kebab-case and rejects paths and capitals", () => {
  assert.equal(validateName("job-search"), "job-search");
  for (const bad of ["../secrets", "Job", "a/b", "", "-x", "x_y"]) {
    assert.throws(() => validateName(bad), /Invalid context name/);
  }
});

test("replacing a section keeps the other sections and the log", () => {
  const out = applyUpdate(DOC, {
    sections: { "current state": "Two interviews booked." },
    date: "2026-12-05",
  });
  assert.match(out, /## Current state\n\nTwo interviews booked\.\n/);
  assert.doesNotMatch(out, /Applied to 3 places/);
  assert.match(out, /## Goal\n\nLand an ML role\./);
  assert.match(out, /- 2026-01-01: Started\./);
});

test("a new section goes before the log, and log entries append with the date", () => {
  const out = applyUpdate(DOC, {
    sections: { Decisions: "- Skip startups: need visa sponsorship." },
    log: "Booked two\ninterviews.",
    date: "2026-12-05",
  });
  assert.ok(out.indexOf("## Decisions") < out.indexOf("## Log"));
  assert.match(out, /- 2026-01-01: Started\.\n- 2026-12-05: Booked two interviews\.\n$/);
});

test("frontmatter gets today's date and a new description", () => {
  const { meta } = splitFrontmatter(applyUpdate(DOC, { description: "New summary", date: "2026-12-05" }));
  assert.deepEqual(meta, { description: "New summary", updated: "2026-12-05" });
});

test("headings inside code fences are not treated as sections", () => {
  const doc = "# X\n\n## Notes\n\n```md\n## Log\n```\n";
  const out = applyUpdate(doc, { log: "hi", date: "2026-12-05" });
  assert.match(out, /```md\n## Log\n```\n\n## Log\n\n- 2026-12-05: hi\n$/);
});

test("store creates from the template, lists, reads, and skips non-context files", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ctx-"));
  try {
    const store = new ContextStore(dir);
    await writeFile(path.join(dir, "_template.md"), "## Goal\n\n## Log\n");
    await writeFile(path.join(dir, "README.md"), "not a context");

    await assert.rejects(store.update("cs-4804", { log: "x" }), /Pass create: true/);
    const { created } = await store.update("cs-4804", {
      create: true,
      description: "Grad ML course",
      sections: { Goal: "Get an A." },
      log: "Created.",
    });
    assert.equal(created, true);

    const text = await readFile(path.join(dir, "cs-4804.md"), "utf8");
    assert.match(
      text,
      /^---\ndescription: Grad ML course\nupdated: \d{4}-\d\d-\d\d\n---\n\n# Cs 4804\n\n## Goal\n\nGet an A\./,
    );
    assert.equal(await store.read("cs-4804"), text);

    assert.deepEqual(
      (await store.list()).map((c) => [c.name, c.description]),
      [["cs-4804", "Grad ML course"]],
    );
    await assert.rejects(store.read("nope"), /No context named "nope"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
