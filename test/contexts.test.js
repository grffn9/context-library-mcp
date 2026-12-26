import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink, utimes } from "node:fs/promises";
import { existsSync } from "node:fs";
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

test("validateName accepts kebab-case paths and rejects anything else", () => {
  assert.equal(validateName("job-search"), "job-search");
  assert.equal(validateName("seedling/beta-testers"), "seedling/beta-testers");
  for (const bad of ["../secrets", "a/../b", "Job", "a/B", "/a", "a/", "a//b", "a\\b", "", "-x", "x_y"]) {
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

const SECTIONS = "# T\n\n## A\n\nold a\n\n## B\n\nkeep b\n\n## Log\n\n- 2026-01-01: Started.\n";
const setA = (doc, text) => applyUpdate(doc, { sections: { A: text }, date: "2026-12-05" });

test("an unclosed code fence never makes an update delete later sections", () => {
  const closed = setA(SECTIONS, "```sh\nnpm i"); // the fence is closed when it's saved
  assert.match(closed, /## A\n\n```sh\nnpm i\n```\n\n## B/);
  const byHand = SECTIONS.replace("old a", "```sh\nnpm i"); // as a person might leave it
  for (const doc of [closed, byHand]) {
    const out = setA(doc, "fixed");
    assert.match(out, /## A\n\nfixed\n\n## B\n\nkeep b\n\n## Log\n\n- 2026-01-01: Started\.\n$/);
  }
});

test("fences close only on a matching marker", () => {
  for (const block of ["~~~\n```\n~~~", "````md\n```\n## B\n````", "``` not a fence ``` here"]) {
    const out = setA(SECTIONS.replace("old a", block), "new a");
    assert.match(out, /## A\n\nnew a\n\n## B\n\nkeep b\n\n## Log\n\n- 2026-01-01/);
  }
});

test("a section ends at a level-1 or indented heading", () => {
  for (const next of ["# Appendix", " ## Indented"]) {
    const out = setA(`# T\n\n## A\n\nold\n\n${next}\n\nkeep me\n`, "new");
    assert.ok(out.includes(`## A\n\nnew\n\n${next}\n\nkeep me\n`));
  }
});

test("headings that end in # or are passed with ## match their section", () => {
  const once = applyUpdate("# T\n", { sections: { "Learn C#": "one" } });
  const twice = applyUpdate(once, { sections: { "## Learn C#": "two" } });
  assert.equal(twice.match(/^## /gm).length, 1);
  assert.match(twice, /## Learn C#\n\ntwo/);
});

test("sections that would break the file are refused", () => {
  assert.throws(() => setA(SECTIONS, "intro\n\n## Sub\n\ndetail"), /contains the heading "Sub"/);
  assert.throws(() => setA(SECTIONS, { text: "x" }), /must be text/);
  assert.throws(() => applyUpdate(SECTIONS, { sections: '{"A":"n"}' }), /must be an object/);
  assert.match(setA(SECTIONS, "### Sub\n\n```md\n## Example\n```"), /## Example/);
});

test("text between two --- rules at the top is kept", () => {
  const out = applyUpdate("---\n\nintro text\n\n---\n\n## Log\n", { log: "hi", date: "2026-12-05" });
  assert.match(out, /^---\nupdated: 2026-12-05\n---\n\n---\n\nintro text\n\n---\n/);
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

async function withStore(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "ctx-"));
  try {
    await fn(new ContextStore(dir), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a sub-context is saved in a folder named after its parent, titled from its own name", () =>
  withStore(async (store, dir) => {
    await store.update("acme", { create: true });
    const { name, file } = await store.update("acme/big-client", { create: true, log: "Created." });
    assert.equal(name, "acme/big-client");
    assert.equal(file, path.join(dir, "acme", "big-client.md"));
    assert.match(await readFile(file, "utf8"), /\n# Big Client\n/);
    assert.equal(await store.read("acme/big-client"), await readFile(file, "utf8"));
  }));

test("a sub-context needs its parent to exist first", () =>
  withStore(async (store, dir) => {
    await assert.rejects(
      store.update("acme/big-client", { create: true }),
      /No context named "acme" to put "acme\/big-client" under/,
    );
    assert.deepEqual(await store.list(), []);

    // A sub-context added by hand without its parent can still be updated.
    await mkdir(path.join(dir, "solo"));
    await writeFile(path.join(dir, "solo", "child.md"), "# Child\n");
    await store.update("solo/child", { log: "Still works." });
  }));

test("updating a sub-context leaves its parent unchanged", () =>
  withStore(async (store) => {
    await store.update("acme", { create: true, sections: { Goal: "Grow." } });
    const before = await store.read("acme");
    await store.update("acme/big-client", { create: true, sections: { Goal: "Ship the site." } });
    assert.equal(await store.read("acme"), before);
  }));

test("list puts sub-contexts right after their parent and skips non-context folders", () =>
  withStore(async (store, dir) => {
    for (const name of ["acme", "acme-archive", "acme/zed", "acme/big-client", "acme/big-client/website"]) {
      await store.update(name, { create: true });
    }
    for (const folder of ["_drafts", ".hidden", "node_modules"]) {
      await mkdir(path.join(dir, folder));
      await writeFile(path.join(dir, folder, "note.md"), "# Note\n");
    }
    assert.deepEqual(
      (await store.list()).map((c) => c.name),
      ["acme", "acme/big-client", "acme/big-client/website", "acme/zed", "acme-archive"],
    );
  }));

test("a linked folder can't be used to read or write outside the contexts folder", () =>
  withStore((store, dir) =>
    withStore(async (_, outside) => {
      await writeFile(path.join(outside, "secret.md"), "# Secret\n");
      await store.update("acme", { create: true });
      await symlink(outside, path.join(dir, "acme"), "junction"); // plain symlink except on Windows

      await assert.rejects(store.read("acme/secret"), /"acme" is a link/);
      await assert.rejects(store.update("acme/secret", { log: "x" }), /"acme" is a link/);
      await assert.rejects(store.update("acme/new", { create: true }), /"acme" is a link/);
      assert.equal(await readFile(path.join(outside, "secret.md"), "utf8"), "# Secret\n");
    }),
  ));

test("a linked file can't be used to read outside the contexts folder", (t) =>
  withStore(async (store, dir) => {
    await writeFile(path.join(dir, "_outside.txt"), "secret");
    try {
      await symlink(path.join(dir, "_outside.txt"), path.join(dir, "leak.md"), "file");
    } catch (err) {
      if (err.code !== "EPERM") throw err;
      return t.skip("this Windows account can't make file links");
    }
    await assert.rejects(store.read("leak"), /its file is a link/);
    await assert.rejects(store.update("leak", { log: "x" }), /its file is a link/);
  }));

test("simultaneous updates are all saved", () =>
  withStore(async (store, dir) => {
    await store.update("acme", { create: true });
    const stores = [store, new ContextStore(dir)]; // as if two tools each ran a server
    await Promise.all(Array.from({ length: 20 }, (_, i) => stores[i % 2].update("acme", { log: `n${i}.` })));
    const text = await store.read("acme");
    for (let i = 0; i < 20; i++) assert.ok(text.includes(`: n${i}.\n`), `entry ${i} was lost`);
    assert.deepEqual(await readdir(dir), ["acme.md"]); // no lock or temp file left
  }));

test("a lock left by a crash is cleared", () =>
  withStore(async (store, dir) => {
    const lock = path.join(dir, ".update.lock");
    await writeFile(lock, "");
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    await store.update("acme", { create: true });
    assert.deepEqual(await readdir(dir), ["acme.md"]);
  }));

test("a sub-context asked for without its parent's name gets its full name suggested", () =>
  withStore(async (store) => {
    await store.update("acme", { create: true });
    await store.update("acme/big-client", { create: true });
    const suggestion = /No context named "big-client"\. Did you mean acme\/big-client\?/;
    await assert.rejects(store.read("big-client"), suggestion);
    await assert.rejects(store.update("big-client", { log: "x" }), suggestion);
  }));

test("a code block that is never closed can't make an update delete another section", () => {
  const open = "# T\n\n## A\n\n```\ncode\n\n## B\n\nold\n\n## Log\n";
  const js = "KEEP\n\n```js\nx\n```";
  const set = (doc, sections) => applyUpdate(doc, { sections, date: "2026-12-05" });

  // Saving a code block after the open one would pair the two and hide "## B".
  assert.throws(() => set(open, { B: js }), /Can't save section "B": a code block in "A" is never closed/);
  assert.throws(() => set(open, { B: js, A: "new" }), /Nothing was saved/);
  // Closing it first works.
  const fixed = set(open, { A: "```\ncode\n```" });
  assert.match(
    set(set(fixed, { B: js }), { A: "new" }),
    /## A\n\nnew\n\n## B\n\nKEEP\n\n```js\nx\n```\n\n## Log/,
  );

  // Already like that on disk, with and without a language on B's block.
  for (const block of [js, "KEEP\n\n```\nx\n```"]) {
    assert.throws(() => set(open.replace("old", block), { A: "new" }), /would also delete "B"/);
  }
  // A code block that shows a heading on purpose can still be replaced.
  const example = "# T\n\n## A\n\n```md\n## Example\n```\n\n## B\n\n```js\nx\n```\n";
  assert.match(set(example, { A: "new" }), /## A\n\nnew\n\n## B\n\n```js\nx\n```\n$/);
});

test("section names with a line break are refused, and closing #s don't make a second section", () => {
  assert.throws(() => applyUpdate(SECTIONS, { sections: { "New\n## A": "x" } }), /must be one line/);
  const once = applyUpdate("# T\n", { sections: { "Notes #": "one" } });
  const twice = applyUpdate(once, { sections: { "Notes #": "two" } });
  assert.deepEqual(twice.match(/^## .*/gm), ["## Notes"]);
});

test("headings between --- rules at the top are kept", () => {
  for (const top of ["---\n---\n\n# T\n\n---", "---\n# Plan\n## Key facts\n---"]) {
    const out = applyUpdate(`${top}\n\n## Goal\n\ng\n`, { log: "hi", date: "2026-12-05" });
    for (const heading of top.match(/^#+ .*/gm))
      assert.ok(out.includes(`\n${heading}\n`), `${heading} was lost`);
  }
});

test("other frontmatter is kept as written", () => {
  const extra = "# mine\nversion: 1.10\nid: 007\nhex: 0x1F\ndone: true\nempty:\ntags: [a, b]\n";
  const out = applyUpdate(`---\n${extra}updated: 2026-01-01\n---\n\n# T\n`, { date: "2026-12-05" });
  for (const line of extra
    .trim()
    .split("\n")
    .filter((l) => !l.startsWith("tags"))) {
    assert.ok(out.includes(`${line}\n`), `${line} changed:\n${out}`);
  }
  assert.deepEqual(splitFrontmatter(out).meta.tags, ["a", "b"]);
  assert.match(out, /updated: 2026-12-05\n/);
});

test("a description that needs quoting reads back the same", () => {
  for (const description of ["Review: code #1", "- a", "\"q\" and 's'", "x ".repeat(80).trim()]) {
    assert.equal(splitFrontmatter(applyUpdate(DOC, { description })).meta.description, description);
  }
});

test("a custom template can have a byte-order mark and frontmatter", () =>
  withStore(async (store, dir) => {
    await writeFile(
      path.join(dir, "_template.md"),
      "\ufeff---\nkind: area\ndescription: tpl\n---\n\n## Goal\n\nph\n",
    );
    const made = await store.update("acme", {
      create: true,
      description: "mine",
      sections: { Goal: "real" },
    });
    assert.match(
      made.text,
      /^---\nkind: area\ndescription: mine\nupdated: .*\n---\n\n# Acme\n\n## Goal\n\nreal\n$/,
    );
    await writeFile(path.join(dir, "_template.md"), "\ufeff## Goal\n\nph\n");
    const { text } = await store.update("other", { create: true, sections: { Goal: "real" } });
    assert.match(text, /# Other\n\n## Goal\n\nreal\n$/);
  }));

test("a file whose name differs only in case is reported, not used", () =>
  withStore(async (store, dir) => {
    await writeFile(path.join(dir, "Acme.md"), "# Mine\n");
    const wrong = existsSync(path.join(dir, "acme.md")) // Windows and macOS
      ? /its file is Acme\.md\. Rename it to acme\.md first/
      : /No context named "acme"/;
    await assert.rejects(store.read("acme"), wrong);
    await assert.rejects(store.update("acme", { log: "x" }), wrong);
    assert.deepEqual(await readdir(dir), ["Acme.md"]);
  }));

test("two updates waiting on a crashed lock both save", () =>
  withStore(async (store, dir) => {
    await store.update("acme", { create: true });
    for (let round = 0; round < 5; round++) {
      const lock = path.join(dir, ".update.lock");
      await writeFile(lock, "crashed");
      const old = new Date(Date.now() - 60_000);
      await utimes(lock, old, old);
      const stores = Array.from({ length: 4 }, () => new ContextStore(dir));
      await Promise.all(stores.map((s, i) => s.update("acme", { log: `r${round}n${i}.` })));
      const text = await store.read("acme");
      for (let i = 0; i < 4; i++) assert.ok(text.includes(`r${round}n${i}.`), `r${round}n${i} was lost`);
    }
    assert.deepEqual(await readdir(dir), ["acme.md"]);
  }));

test("an update never removes a lock that has become someone else's", () =>
  withStore(async (store, dir) => {
    const lock = path.join(dir, ".update.lock");
    await store.withLock(() => writeFile(lock, "another owner"));
    assert.equal(await readFile(lock, "utf8"), "another owner");
  }));

test("a mistyped name doesn't make the contexts folder", () =>
  withStore(async (_, dir) => {
    const missing = path.join(dir, "none");
    await assert.rejects(new ContextStore(missing).update("x", { log: "y" }), /Pass create: true/);
    assert.equal(existsSync(missing), false);
  }));
