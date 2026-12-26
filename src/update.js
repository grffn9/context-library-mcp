// Update a context with git sync: pull, save and commit as one step under the store's lock, so
// nothing else can pull or save in between and undo a change. Pushing doesn't touch the files, so it
// comes after the lock is released.

import { existsSync } from "node:fs";

export async function updateContext(store, sync, name, options) {
  await store.checkBeforeLock(name, options);
  // Taking the lock makes the folder, so look for it first.
  const missing = sync.enabled && !existsSync(sync.dir) ? await sync.pullNow() : null;
  const { saved, warnings } = await store.withLock(async () => {
    const warnings = [missing ?? (await sync.pull({ force: true }))];
    if (await sync.conflicted(store.file(name))) {
      throw new Error(
        `"${name}" has merge conflicts that aren't resolved yet. Fix them in ${store.file(name)} and ` +
          "commit the merge, then try again. Nothing was saved.",
      );
    }
    const saved = await store.updateLocked(name, options);
    if (!missing) {
      warnings.push(
        await sync.commit(saved.file, `${saved.created ? "Add" : "Update"} ${saved.name} context`),
      );
    }
    return { saved, warnings };
  });
  if (!missing && !warnings[1]) warnings.push(await sync.push());
  return { ...saved, warning: warnings.filter(Boolean).join("; ") };
}
