import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { access, mkdir, readFile, rename, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";

import {
  composeWire,
  configuredWireRoot,
  defineService,
  defineServiceCatalog,
  initializeWire,
  googleDocsService,
  loadWireConfig,
  openWireRegistry,
  switchWireBackend,
  wireRelativePath,
} from "../dist/index.js";

const testRoot = join(realpathSync(tmpdir()), "wire-ts-operations");

before(async () => {
  await rm(testRoot, { recursive: true, force: true });
  // Stop workspace discovery before it reaches a real registry above the fixture.
  await mkdir(join(testRoot, ".wire"), { recursive: true, mode: 0o700 });
});

after(async () => {
  await rm(testRoot, { recursive: true, force: true });
});

function filesystem() {
  return {
    exists: async (path) => access(path).then(() => true, () => false),
    isFile: async (path) => stat(path).then((value) => value.isFile(), () => false),
    readText: (path) => readFile(path, "utf8"),
    writeText: async (path, contents) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, contents); },
    remove: (path) => unlink(path),
  };
}

const workspace = {
  configuredRoot: configuredWireRoot,
  initialize: initializeWire,
  loadConfig: loadWireConfig,
  openRegistry: openWireRegistry,
  relativePath: wireRelativePath,
  switchBackend: switchWireBackend,
};

function watchHarness() {
  const fileWatchers = [];
  const intervals = [];
  return {
    fileWatchers,
    intervals,
    capability: {
      watchFile: (path, onChange) => {
        const watcher = { path, onChange, closed: false };
        fileWatchers.push(watcher);
        return { close: () => { watcher.closed = true; } };
      },
      every: (milliseconds, onTick) => {
        const interval = { milliseconds, onTick, closed: false };
        intervals.push(interval);
        return { close: () => { interval.closed = true; } };
      },
    },
    triggerFile: async (path) => {
      for (const watcher of fileWatchers.filter((item) => item.path === path && !item.closed)) await watcher.onChange();
    },
    tick: async () => {
      for (const interval of intervals.filter((item) => !item.closed)) await interval.onTick();
    },
  };
}

async function waitUntil(predicate) {
  const deadline = Date.now() + 1000;
  while (!await predicate() && Date.now() < deadline) await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  assert.equal(await predicate(), true);
}

function catalog(fetches, upload) {
  return defineServiceCatalog([
    defineService({
      name: "notion",
      matches: (url) => url.hostname === "notion.test",
      parse: (url) => ({ service: "notion", identifier: url.pathname.slice(1), type: "document" }),
      fetch: async (_input, url, source) => fetches(url, source),
      ...(upload === undefined ? {} : { upload: async (_input, markdown, markdownPath) => upload(markdown, markdownPath) }),
    }),
    defineService({
      name: "slack",
      matches: (url) => url.hostname === "slack.test",
      parse: (url) => ({ service: "slack", identifier: url.pathname.slice(1), type: "message-thread" }),
      fetch: async (_input, url, source) => fetches(url, source),
    }),
  ]);
}

function createWire(home, fetches, opened = [], upload) {
  return composeWire({
    home,
    fetchInput: {},
    catalog: catalog(fetches, upload),
    filesystem: filesystem(),
    workspace,
    initialization: { backend: "sqlite", registryPath: "registry.sqlite3" },
    now: () => new Date("2026-06-10T12:00:00.000Z"),
    open: async (path) => { opened.push(path); },
  });
}

function createSynchronizingWire(home, synchronize, watch) {
  return composeWire({
    home,
    fetchInput: {},
    catalog: defineServiceCatalog([defineService({
      name: "sync",
      matches: (url) => url.hostname === "sync.test",
      parse: (url) => ({ service: "sync", identifier: url.pathname.slice(1), type: "project" }),
      fetch: async () => ({ title: "Project", markdown: "# Remote\n", data: { revision: 1 } }),
      synchronize: async (_input, url, source, base, markdown, markdownPath) => synchronize(url, source, base, markdown, markdownPath),
    })]),
    filesystem: filesystem(),
    workspace,
    initialization: { backend: "sqlite", registryPath: "registry.sqlite3" },
    ...(watch === undefined ? {} : { watch }),
    now: () => new Date("2026-06-10T12:00:00.000Z"),
    open: async () => {},
  });
}

for (const backend of ["sqlite", "files"]) {
  test(`${backend} create and repeated sync preserve location and link data`, async () => {
    const project = join(testRoot, `${backend}-resync`);
    await mkdir(join(project, "docs"), { recursive: true });
    await initializeWire(project, backend, backend === "sqlite" ? "registry.sqlite3" : "records");
    let revision = 0;
    const wire = createWire(project, async () => {
      revision += 1;
      return { title: revision === 1 ? "Original" : "Renamed", markdown: `# Revision ${revision}\n`, data: { revision } };
    });
    const first = await wire.attach("https://notion.test/page", join(project, "docs"));
    const registry = await openWireRegistry(project, project);
    await registry.put({
      ...first.resource,
      filesystem_links: [
        { path: "docs/original.md", role: "primary", data: { format: "markdown", custom: true } },
        { path: "docs/assets/image.png", role: "asset", data: { sha256: "abc" } },
      ],
      relationships: [{ target_id: "old", type: "references", data: { url: "https://notion.test/old" } }],
    });
    const second = await wire.sync(first.path, project);
    assert.equal(second.path, first.path);
    assert.equal(await readFile(first.path, "utf8"), "# Revision 2\n");
    assert.deepEqual(second.resource.filesystem_links, [
      { path: "docs/assets/image.png", role: "asset", data: { sha256: "abc" } },
      { path: "docs/original.md", role: "primary", data: { custom: true, format: "markdown" } },
    ]);
    assert.deepEqual(second.resource.relationships, []);
    assert.deepEqual(second.resource.data, [
      { namespace: "notion", key: "snapshot", value: { revision: 2, markdown: "# Revision 2\n" } },
      { namespace: "wire", key: "synced_at", value: "2026-06-10T12:00:00.000Z" },
      { namespace: "wire", key: "title", value: "Renamed" },
    ]);
    assert.equal((await wire.listResources(project)).length, 1);
  });
}

test("view returns fetched document without writes or registry mutation", async () => {
  const project = join(testRoot, "view-purity");
  await mkdir(project);
  const wire = createWire(project, async () => ({ title: "Viewed", markdown: "# Viewed\n", data: { viewed: true } }));
  assert.deepEqual(await wire.view("https://notion.test/page"), { title: "Viewed", markdown: "# Viewed\n", data: { viewed: true } });
  assert.equal(await filesystem().exists(join(project, ".wire")), false);
  assert.deepEqual(await import("node:fs/promises").then(({ readdir }) => readdir(project)), []);
});

test("attach automatically initializes the global workspace", async () => {
  const home = join(testRoot, "attach-auto-init-home");
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const wire = createWire(home, async () => ({ title: "Document", markdown: "# Document\n", data: {} }));
  const result = await wire.attach("https://notion.test/page", project);
  assert.equal(result.path, join(project, "document.md"));
  assert.deepEqual(result.resource.filesystem_links, [{ path: "project/document.md", role: "primary", data: { format: "markdown" } }]);
  assert.equal(await filesystem().exists(join(home, ".wire", "config.json")), true);
  assert.equal(await filesystem().exists(join(project, ".wire")), false);
});

test("downloadSource writes Markdown without creating a registry entry", async () => {
  const project = join(testRoot, "download-source");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = createWire(project, async () => ({ title: "Downloaded Page", markdown: "# Downloaded\n", data: { revision: 1 } }));
  const result = await wire.downloadSource("https://notion.test/page", project);
  assert.equal(result.path, join(project, "downloaded-page.md"));
  assert.equal(await readFile(result.path, "utf8"), "# Downloaded\n");
  assert.deepEqual(result.summary, { action: "downloaded", added: 1, modified: 0, removed: 0, remote: "https://notion.test/page", local: result.path });
  assert.deepEqual(await (await openWireRegistry(project, project)).listResources(), []);
});

test("downloadSource preserves tracked local files and snapshots", async () => {
  const project = join(testRoot, "download-source-tracked-collision");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  let revision = 0;
  const wire = createWire(project, async () => {
    revision += 1;
    return { title: "Document", markdown: `# Revision ${revision}\n`, data: { revision } };
  });
  const attached = await wire.attach("https://notion.test/page", project);
  const downloaded = await wire.downloadSource("https://notion.test/page", project);
  const registry = await openWireRegistry(project, project);
  const resource = await registry.get(attached.resource.id);

  assert.equal(attached.path, join(project, "document.md"));
  assert.equal(downloaded.path, join(project, "document-notion-page.md"));
  assert.equal(await readFile(attached.path, "utf8"), "# Revision 1\n");
  assert.equal(await readFile(downloaded.path, "utf8"), "# Revision 2\n");
  assert.deepEqual(resource.data.find((item) => item.namespace === "notion" && item.key === "snapshot").value, { revision: 1, markdown: "# Revision 1\n" });
});

test("registry operations automatically initialize the global workspace", async () => {
  const home = join(testRoot, "auto-init-home");
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const wire = createWire(home, async () => ({ title: "unused", markdown: "", data: {} }));
  assert.deepEqual(await wire.listResources(project), []);
  assert.deepEqual(await wire.syncAll(project), []);
  assert.equal(await filesystem().exists(join(home, ".wire", "config.json")), true);
  assert.equal(await filesystem().exists(join(project, ".wire")), false);
});

test("switch-db automatically initializes the global workspace", async () => {
  const home = join(testRoot, "switch-auto-init-home");
  const project = join(home, "project");
  await mkdir(join(project, ".wire", "auth"), { recursive: true });
  const wire = createWire(home, async () => ({ title: "unused", markdown: "", data: {} }));
  const result = await wire.switchBackend(project);
  assert.deepEqual(result, {
    root: join(home, ".wire"),
    from: "sqlite",
    to: "files",
    fromPath: join(home, ".wire", "registry.sqlite3"),
    toPath: join(home, ".wire", "records"),
    resources: 0,
  });
  assert.equal(await filesystem().exists(join(project, ".wire", "config.json")), false);
});

test("sync uploads existing unregistered markdown after automatically initializing the global workspace", async () => {
  const home = join(testRoot, "sync-upload-local-home");
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const markdownPath = join(project, "questions_grouped.md");
  await writeFile(markdownPath, "# Questions\n\nBody\n");
  const uploads = [];
  const wire = createWire(
    home,
    async () => ({ title: "unused", markdown: "", data: {} }),
    [],
    async (markdown, path) => {
      uploads.push({ markdown, path });
      return { url: "https://notion.test/uploaded", title: "Questions", markdown: "# Questions\n\nBody\n", data: { page_id: "uploaded", markdown: "# Questions\n\nBody\n" } };
    },
  );
  const result = await wire.sync(markdownPath, project);
  assert.deepEqual(uploads, [{ markdown: "# Questions\n\nBody\n", path: markdownPath }]);
  assert.equal(result.path, markdownPath);
  assert.equal(result.resource.id, "notion:uploaded");
  assert.equal(result.resource.urls[0], "https://notion.test/uploaded");
  assert.deepEqual(result.resource.filesystem_links, [{ path: "project/questions_grouped.md", role: "primary", data: { format: "markdown" } }]);
  assert.equal(await readFile(markdownPath, "utf8"), "# Questions\n\nBody\n");
  assert.equal(await filesystem().exists(join(home, ".wire", "config.json")), true);
  assert.equal(await filesystem().exists(join(project, ".wire")), false);
  assert.deepEqual(result.summary, { action: "uploaded", added: 0, modified: 0, removed: 0, remote: "https://notion.test/uploaded", local: markdownPath });
});

test("sync shares only a successfully uploaded or synced Notion page", async () => {
  const home = join(testRoot, "share-org");
  await mkdir(home);
  const file = join(home, "note.md");
  const markdown = "# Note\n";
  await writeFile(file, markdown);
  const page = { title: "Note", markdown, data: { markdown } };
  let fetched = 0;
  const wire = createWire(home, async () => { fetched++; return page; }, [], async () => ({ ...page, url: "https://notion.test/new" }));
  const shared = [];
  const share = async id => { shared.push(id); return id; };
  await wire.sync(file, home, share);
  await wire.sync(file, home);
  await wire.sync(file, home, share);
  assert.deepEqual(shared, ["new", "new"]);
  const slack = await wire.attach("https://slack.test/thread", home);
  const before = fetched;
  await assert.rejects(wire.sync(slack.path, home, share), /only supported for Notion/);
  await assert.rejects(wire.sync(slack.path, home, undefined, "🔥"), /--icon is only supported for Notion pages/);
  assert.equal(fetched, before);
  await assert.rejects(wire.sync("missing.md", home, share));
  assert.deepEqual(shared, ["new", "new"]);
});

test("create extracts supported relationships and returns JSON-shaped data", async () => {
  const project = join(testRoot, "relationships");
  await mkdir(project);
  const wire = createWire(project, async () => ({
    title: "Links",
    markdown: "https://slack.test/thread https://notion.test/page https://example.com/ignored https://slack.test/thread.",
    data: { blocks: [1, 2] },
  }));
  const result = await wire.attach("https://notion.test/page", project);
  assert.deepEqual(result.resource.relationships, [{ target_id: "slack:thread", type: "references", data: { url: "https://slack.test/thread" } }]);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.equal(result.markdown, await readFile(result.path, "utf8"));
  assert.deepEqual(result.summary, { action: "attached", added: 1, modified: 0, removed: 0, remote: "https://notion.test/page", local: result.path });
  const repeated = await wire.attach("https://notion.test/page", project);
  assert.equal(repeated.path, result.path);
  assert.deepEqual(repeated.summary, { action: "synced", added: 0, modified: 0, removed: 0, remote: "https://notion.test/page", local: result.path });
});

test("attach rejects existing resources with local edits", async () => {
  const project = join(testRoot, "attach-local-edits");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = createWire(project, async () => ({ title: "Document", markdown: "# Remote\n", data: { markdown: "# Remote\n" } }));
  const created = await wire.attach("https://notion.test/page", project);
  await writeFile(created.path, "# Local edit\n");
  await assert.rejects(() => wire.attach("https://notion.test/page", project), /Local edits exist for document\.md\. Run `wire sync document\.md` before attaching this URL again\./);
  assert.equal(await readFile(created.path, "utf8"), "# Local edit\n");
});

test("create keeps clean titles and adds stable identity only on filename collision", async () => {
  const project = join(testRoot, "filename-collision");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = createWire(project, async () => ({ title: "Weekly Sync", markdown: "# Weekly Sync\n", data: {} }));
  const first = await wire.attach("https://notion.test/one", project);
  const second = await wire.attach("https://notion.test/two", project);
  const longIdentifier = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-extra";
  const third = await wire.attach(`https://notion.test/${longIdentifier}`, project);
  const suffix = `notion-${longIdentifier}`;
  const compact = `${suffix.slice(0, 32)}-${createHash("sha256").update(suffix).digest("hex").slice(0, 10)}`;
  assert.equal(first.path, join(project, "weekly-sync.md"));
  assert.equal(second.path, join(project, "weekly-sync-notion-two.md"));
  assert.equal(third.path, join(project, `weekly-sync-${compact}.md`));
});

for (const operation of ["attach", "downloadSource"]) {
  test(`${operation} preserves occupied fallback filenames`, async () => {
    const project = join(testRoot, `${operation}-occupied-fallback`);
    await mkdir(project);
    const wire = createWire(project, async () => ({ title: "Document", markdown: "# Remote\n", data: {} }));
    const occupied = ["document.md", "document-notion-page.md", "document-notion-page-2.md"];
    for (const name of occupied) await writeFile(join(project, name), `Local contents of ${name}\n`);
    const result = await wire[operation]("https://notion.test/page", project);
    for (const name of occupied) assert.equal(await readFile(join(project, name), "utf8"), `Local contents of ${name}\n`);
    assert.equal(await readFile(result.path, "utf8"), "# Remote\n");
  });
}

test("attach reserves paths belonging to resources with missing local files", async () => {
  const project = join(testRoot, "attach-missing-registered-file");
  await mkdir(project);
  const wire = createWire(project, async (_url, source) => ({ title: "Document", markdown: `# ${source.identifier}\n`, data: {} }));
  const first = await wire.attach("https://notion.test/one", project);
  await unlink(first.path);
  const second = await wire.attach("https://notion.test/two", project);
  assert.notEqual(second.path, first.path);
  await wire.download(first.resource.id, project);
  assert.equal(await readFile(second.path, "utf8"), "# two\n");
  assert.equal((await wire.showResource(second.path, project)).id, second.resource.id);
});

test("sync-all preserves registered subdirectories", async () => {
  const project = join(testRoot, "sync-all");
  await mkdir(join(project, "one"), { recursive: true });
  await mkdir(join(project, "two", "nested"), { recursive: true });
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = createWire(project, async (url) => ({ title: url.endsWith("one") ? "One" : "Two", markdown: `# ${url}\n`, data: {} }));
  await wire.attach("https://notion.test/one", join(project, "one"));
  await wire.attach("https://notion.test/two", join(project, "two", "nested"));
  const results = await wire.syncAll(project);
  assert.deepEqual(results.map((result) => result.path), [join(project, "one", "one.md"), join(project, "two", "nested", "two.md")]);
});

test("sync-all launched from a subdirectory syncs only resources inside that tree", async () => {
  const project = join(testRoot, "sync-all-scoped");
  await mkdir(join(project, "one"), { recursive: true });
  await mkdir(join(project, "two", "nested"), { recursive: true });
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = createWire(project, async (url) => ({ title: url.endsWith("one") ? "One" : "Two", markdown: `# ${url}\n`, data: {} }));
  await wire.attach("https://notion.test/one", join(project, "one"));
  await wire.attach("https://notion.test/two", join(project, "two", "nested"));
  const oneResults = await wire.syncAll(join(project, "one"));
  assert.deepEqual(oneResults.map((result) => result.path), [join(project, "one", "one.md")]);
  const twoResults = await wire.syncAll(join(project, "two"));
  assert.deepEqual(twoResults.map((result) => result.path), [join(project, "two", "nested", "two.md")]);
});

test("sync-all rejects directories outside the workspace tree", async () => {
  const home = join(testRoot, "sync-all-outside-home");
  const outside = join(testRoot, "sync-all-outside-target");
  await mkdir(home);
  await mkdir(outside);
  await initializeWire(home, "sqlite", "registry.sqlite3");
  const wire = createWire(home, async () => ({ title: "Document", markdown: "# Document\n", data: {} }));
  await assert.rejects(() => wire.syncAll(outside), /Sync scope is outside the Wire workspace: root .*sync-all-outside-home, path .*sync-all-outside-target/);
});

test("sync-all scopes symlinked launch directories to matching workspace resources", async () => {
  const realProject = join(testRoot, "sync-all-realpath");
  const linkedProject = join(testRoot, "sync-all-link");
  await mkdir(join(realProject, "one"), { recursive: true });
  await mkdir(join(realProject, "two"), { recursive: true });
  await symlink(realProject, linkedProject, "dir");
  await initializeWire(realProject, "sqlite", "registry.sqlite3");
  const wire = createWire(realProject, async (url) => ({ title: url.endsWith("one") ? "One" : "Two", markdown: `# ${url}\n`, data: {} }));
  await wire.attach("https://notion.test/one", join(realProject, "one"));
  await wire.attach("https://notion.test/two", join(realProject, "two"));
  const results = await wire.syncAll(join(linkedProject, "one"));
  assert.deepEqual(results.map((result) => result.path), [join(realProject, "one", "one.md")]);
});

test("sync passes stored snapshot and edited Markdown into service synchronization", async () => {
  const project = join(testRoot, "service-synchronize");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const calls = [];
  const wire = createSynchronizingWire(project, async (url, source, base, markdown, markdownPath) => {
    calls.push({ url, source, base, markdown, markdownPath });
    return { title: "Project", markdown: "# Merged\n", data: { revision: 2 } };
  });
  const created = await wire.attach("https://sync.test/project", project);
  await writeFile(created.path, "# Local edit\n");
  const synced = await wire.sync(created.path, project);
  assert.deepEqual(calls, [{ url: "https://sync.test/project", source: { service: "sync", identifier: "project", type: "project" }, base: { revision: 1, markdown: "# Remote\n" }, markdown: "# Local edit\n", markdownPath: created.path }]);
  assert.equal(await readFile(created.path, "utf8"), "# Merged\n");
  assert.deepEqual(synced.resource.data.find((item) => item.namespace === "sync" && item.key === "snapshot").value, { revision: 2, markdown: "# Merged\n" });
  assert.deepEqual(synced.summary, { action: "uploaded", added: 0, modified: 1, removed: 0, remote: "https://sync.test/project", local: created.path });
});

test("sync summary counts changed lines, not the span between the first and last change", async () => {
  const project = join(testRoot, "service-synchronize-summary");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = createSynchronizingWire(project, async (_url, _source, _base, markdown) => ({ title: "Project", markdown, data: { revision: 2 } }));
  const created = await wire.attach("https://sync.test/project", project);
  const before = `# Remote\n\n${Array.from({ length: 50 }, (_, index) => `line ${index}`).join("\n")}\n`;
  await writeFile(created.path, before);
  await wire.sync(created.path, project);
  await writeFile(created.path, before.replace("line 0\n", "line zero\n").replace("line 49\n", "line forty-nine\nextra\n"));
  const synced = await wire.sync(created.path, project);
  assert.deepEqual(synced.summary, { action: "uploaded", added: 1, modified: 2, removed: 0, remote: "https://sync.test/project", local: created.path });
});

test("sync reports an already-applied draft without counting it as an upload", async () => {
  for (const hasWebEdit of [false, true]) {
    const project = join(testRoot, "synced-existing-" + hasWebEdit);
    await mkdir(project);
    await initializeWire(project, "sqlite", "registry.sqlite3");
    const local = "Saved draft\n", remote = hasWebEdit ? local + "Later web edit\n" : local;
    const wire = createSynchronizingWire(project, async () => ({ title: "Project", markdown: remote, data: { revision: 2 }, wroteRemote: false }));
    const original = await wire.attach("https://sync.test/project", project);
    await writeFile(original.path, local);
    const result = await wire.sync(original.path, project);
    assert.deepEqual(result.summary, { action: hasWebEdit ? "downloaded" : "synced", added: hasWebEdit ? 1 : 0, modified: 0, removed: 0, remote: "https://sync.test/project", local: original.path });
    assert.equal(await readFile(original.path, "utf8"), remote);
    assert.deepEqual(result.resource.data.find(item => item.key === "snapshot").value, { revision: 2, markdown: remote });
  }
});

test("sync rejects local edits for download-only providers", async () => {
  const project = join(testRoot, "download-only-local-edits");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = createWire(project, async () => ({ title: "Thread", markdown: "# Remote\n", data: { markdown: "# Remote\n" } }));
  const created = await wire.attach("https://slack.test/thread", project);
  await writeFile(created.path, "# Local edit\n");
  await assert.rejects(() => wire.sync(created.path, project), /slack is download-only and the local file has edits\. Run `wire download thread\.md` to discard them\./);
  assert.equal(await readFile(created.path, "utf8"), "# Local edit\n");
});

test("sync summary counts same-line replacements as modified", async () => {
  const project = join(testRoot, "modified-summary");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = createSynchronizingWire(project, async () => ({ title: "Project", markdown: "| id | new |\n", data: { revision: 2 } }));
  const created = await wire.attach("https://sync.test/project", project);
  await writeFile(created.path, "| id | old |\n");
  const synced = await wire.sync(created.path, project);
  assert.deepEqual(synced.summary, { action: "uploaded", added: 0, modified: 1, removed: 0, remote: "https://sync.test/project", local: created.path });
});

test("sync marks registered snapshot edits as uploaded and summarizes the base-to-upload diff", async () => {
  const project = join(testRoot, "uploaded-summary");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = composeWire({
    home: project,
    fetchInput: {},
    catalog: defineServiceCatalog([defineService({
      name: "sync",
      matches: (url) => url.hostname === "sync.test",
      parse: (url) => ({ service: "sync", identifier: url.pathname.slice(1), type: "project" }),
      fetch: async () => ({ title: "Project", markdown: "# Remote\n", data: { revision: 1, markdown: "# Remote\n" } }),
      synchronize: async (_input, _url, _source, _base, markdown) => ({ title: "Project", markdown, data: { revision: 2, markdown } }),
    })]),
    filesystem: filesystem(),
    workspace,
    initialization: { backend: "sqlite", registryPath: "registry.sqlite3" },
    now: () => new Date("2026-06-10T12:00:00.000Z"),
    open: async () => {},
  });
  const created = await wire.attach("https://sync.test/project", project);
  await writeFile(created.path, "# Local edit\n");
  const synced = await wire.sync(created.path, project);
  assert.deepEqual(synced.summary, { action: "uploaded", added: 0, modified: 1, removed: 0, remote: "https://sync.test/project", local: created.path });
});

test("sync upload summary ignores provider Markdown canonicalization", async () => {
  const project = join(testRoot, "uploaded-summary-canonicalized");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = composeWire({
    home: project,
    fetchInput: {},
    catalog: defineServiceCatalog([defineService({
      name: "sync",
      matches: (url) => url.hostname === "sync.test",
      parse: (url) => ({ service: "sync", identifier: url.pathname.slice(1), type: "project" }),
      fetch: async () => ({ title: "Project", markdown: "A\nB\n", data: { revision: 1, markdown: "A\nB\n" } }),
      synchronize: async (_input, _url, _source, _base, markdown) => ({ title: "Project", markdown: markdown.replace("B\n", "B normalized\n"), data: { revision: 2, markdown: markdown.replace("B\n", "B normalized\n") } }),
    })]),
    filesystem: filesystem(),
    workspace,
    initialization: { backend: "sqlite", registryPath: "registry.sqlite3" },
    now: () => new Date("2026-06-10T12:00:00.000Z"),
    open: async () => {},
  });
  const created = await wire.attach("https://sync.test/project", project);
  await writeFile(created.path, "A\nB\nC\n");
  const synced = await wire.sync(created.path, project);
  assert.equal(await readFile(created.path, "utf8"), "A\nB normalized\nC\n");
  assert.deepEqual(synced.summary, { action: "uploaded", added: 1, modified: 0, removed: 0, remote: "https://sync.test/project", local: created.path });
});

test("sync marks local Markdown-only canonicalization as synced", async () => {
  const project = join(testRoot, "canonicalized-summary");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = composeWire({
    home: project,
    fetchInput: {},
    catalog: defineServiceCatalog([defineService({
      name: "sync",
      matches: (url) => url.hostname === "sync.test",
      parse: (url) => ({ service: "sync", identifier: url.pathname.slice(1), type: "project" }),
      fetch: async () => ({ title: "Project", markdown: "| id | value |\n| --- | --- |\n| 1 | old |\n", data: { revision: 1, markdown: "| id | value |\n| --- | --- |\n| 1 | old |\n" } }),
      synchronize: async () => ({ title: "Project", markdown: "| id | value |\n| --- | --- |\n| 1 | old |\n", data: { revision: 1, markdown: "| id | value |\n| --- | --- |\n| 1 | old |\n" } }),
    })]),
    filesystem: filesystem(),
    workspace,
    initialization: { backend: "sqlite", registryPath: "registry.sqlite3" },
    now: () => new Date("2026-06-10T12:00:00.000Z"),
    open: async () => {},
  });
  const created = await wire.attach("https://sync.test/project", project);
  await writeFile(created.path, "| id | value |\n| :--- | ---: |\n| 1 | old |\n");
  const synced = await wire.sync(created.path, project);
  assert.equal(await readFile(created.path, "utf8"), "| id | value |\n| --- | --- |\n| 1 | old |\n");
  assert.deepEqual(synced.summary, { action: "synced", added: 0, modified: 1, removed: 0, remote: "https://sync.test/project", local: created.path });
});

test("download returns the same compact summary shape as sync", async () => {
  const project = join(testRoot, "download-summary");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  let revision = 0;
  const wire = createWire(project, async () => {
    revision += 1;
    return { title: "Document", markdown: `# Remote ${revision}\n`, data: { revision } };
  });
  const created = await wire.attach("https://notion.test/page", project);
  await writeFile(created.path, "# Local edit\n");
  const downloaded = await wire.download(created.path, project);
  assert.equal(await readFile(created.path, "utf8"), "# Remote 2\n");
  assert.deepEqual(downloaded.summary, { action: "downloaded", added: 0, modified: 1, removed: 0, remote: "https://notion.test/page", local: created.path });
});

test("download reports downloaded when local Markdown already matches remote", async () => {
  const project = join(testRoot, "download-noop-summary");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = createWire(project, async () => ({ title: "Document", markdown: "# Remote\n", data: {} }));
  const created = await wire.attach("https://notion.test/page", project);
  const downloaded = await wire.download(created.path, project);
  assert.equal(await readFile(created.path, "utf8"), "# Remote\n");
  assert.deepEqual(downloaded.summary, { action: "downloaded", added: 0, modified: 0, removed: 0, remote: "https://notion.test/page", local: created.path });
});

test("detach downloads latest Markdown before removing tracking", async () => {
  const project = join(testRoot, "detach-remove-local-only");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  let revision = 0;
  const wire = createWire(project, async () => {
    revision += 1;
    return { title: "Document", markdown: `# Remote ${revision}\n`, data: { revision } };
  });
  const created = await wire.attach("https://notion.test/page", project);
  await writeFile(created.path, "# Local edit\n");
  const detached = await wire.detach(created.path, project);
  const registry = await openWireRegistry(project, project);
  assert.equal(await readFile(created.path, "utf8"), "# Remote 2\n");
  assert.deepEqual(await registry.listResources(), []);
  assert.deepEqual(detached.summary, { action: "detached", added: 0, modified: 1, removed: 0, remote: "https://notion.test/page", local: created.path });
  await assert.rejects(() => wire.sync("notion:page", project), /Resource not found: notion:page/);
  assert.deepEqual(await wire.syncAll(project), []);
});

test("detach keeps tracking when latest source download fails", async () => {
  const project = join(testRoot, "detach-fetch-required");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = createWire(project, async () => ({ title: "Document", markdown: "# Remote\n", data: {} }));
  const created = await wire.attach("https://notion.test/page", project);
  const offlineWire = createWire(project, async () => { throw new Error("authentication is missing. Run `wire zoom login`"); });
  await assert.rejects(() => offlineWire.detach(created.path, project), /authentication is missing/);
  const registry = await openWireRegistry(project, project);
  assert.deepEqual((await registry.listResources()).map((resource) => resource.id), ["notion:page"]);
});

test("sync absolute file uses its workspace registry", async () => {
  const project = join(testRoot, "absolute-path-project");
  const elsewhere = join(testRoot, "absolute-path-elsewhere");
  await mkdir(project);
  await mkdir(elsewhere);
  const wire = createWire(elsewhere, async () => ({ title: "Document", markdown: "# Document\n", data: {} }));
  const created = await wire.attach("https://notion.test/page", project);
  const synced = await wire.sync(created.path, elsewhere);
  assert.equal(synced.resource.id, "notion:page");
  assert.equal(synced.path, created.path);
});

test("open and show absolute files use their workspace registry", async () => {
  const project = join(testRoot, "absolute-open-project");
  const elsewhere = join(testRoot, "absolute-open-elsewhere");
  await mkdir(project);
  await mkdir(elsewhere);
  const opened = [];
  const wire = createWire(elsewhere, async () => ({ title: "Document", markdown: "# Document\n", data: {} }), opened);
  const created = await wire.attach("https://notion.test/page", project);
  assert.equal((await wire.showResource(created.path, elsewhere)).id, "notion:page");
  assert.equal((await wire.openResource(created.path, elsewhere)).id, "notion:page");
  assert.deepEqual(opened, ["https://notion.test/page"]);
});

test("sync relative file resolves from the launch directory", async () => {
  const project = join(testRoot, "relative-path-project");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = createWire(project, async () => ({ title: "Document", markdown: "# Document\n", data: {} }));
  const created = await wire.attach("https://notion.test/page", project);
  const registry = await openWireRegistry(project, project);
  assert.equal((await registry.findByPath(wireRelativePath(created.path, join(project, ".wire"))))[0].id, "notion:page");
  const synced = await wire.sync("document.md", project);
  assert.equal(synced.resource.id, "notion:page");
  assert.equal(synced.path, created.path);
});

test("sync fails when registered Markdown files are missing", async () => {
  for (const backend of ["sqlite", "files"]) {
    const project = join(testRoot, `deleted-path-${backend}`);
    await mkdir(project);
    await initializeWire(project, backend, backend === "sqlite" ? "registry.sqlite3" : "records");
    let revision = 0;
    const wire = createWire(project, async () => {
      revision += 1;
      return { title: "Document", markdown: `# Revision ${revision}\n`, data: { revision } };
    });
    const created = await wire.attach("https://notion.test/page", project);
    await unlink(created.path);
    await assert.rejects(() => wire.sync("document.md", project), /Linked file missing: document\.md - restore it or run wire detach/);
  }
});

test("sync preserves service metadata written during synchronization", async () => {
  const project = join(testRoot, "sync-service-metadata");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = createSynchronizingWire(project, async (_url, source, _base, markdown, markdownPath) => {
    const registry = await openWireRegistry(project, project);
    const resource = await registry.findByIdentifier(source.service, source.identifier);
    await registry.put({ ...resource, data: [...resource.data, { namespace: "sync", key: "sidecar", value: { blocks: [] } }] });
    return { title: "Project", markdown, data: { revision: 2, path: markdownPath } };
  });
  const created = await wire.attach("https://sync.test/project", project);
  const synced = await wire.sync(created.path, project);
  assert.deepEqual(synced.resource.data.find((item) => item.namespace === "sync" && item.key === "sidecar").value, { blocks: [] });
});

test("sync conflict leaves edited Markdown and stored snapshot unchanged", async () => {
  const project = join(testRoot, "service-conflict");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = createSynchronizingWire(project, async () => { throw new Error("Conflicting edits"); });
  const created = await wire.attach("https://sync.test/project", project);
  await writeFile(created.path, "# Local edit\n");
  await assert.rejects(() => wire.sync(created.path, project), /Conflicting edits/);
  assert.equal(await readFile(created.path, "utf8"), "# Local edit\n");
  const stored = await wire.showResource(created.path, project);
  assert.deepEqual(stored.data.find((item) => item.namespace === "sync" && item.key === "snapshot").value, { revision: 1, markdown: "# Remote\n" });
});

test("a sync with unchanged Markdown leaves its modification time alone", async () => {
  const project = join(testRoot, "unchanged-mtime");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const wire = createSynchronizingWire(project, async (_url, _source, _base, markdown) => ({ title: "Project", markdown, data: { revision: 2 } }));
  const created = await wire.attach("https://sync.test/project", project);
  await utimes(created.path, 1, 1);
  await wire.sync(created.path, project);
  assert.equal((await stat(created.path)).mtimeMs, 1000);
});

test("an edit during upload survives and the retry uses the committed Markdown as base", async () => {
  const project = join(testRoot, "edit-during-sync");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  let remote = "# Remote\n", requests = 0;
  const wire = createSynchronizingWire(project, async (_url, _source, base, markdown, path) => {
    assert.equal(base.markdown, remote);
    remote = markdown;
    if (++requests === 1) await writeFile(path, "# More typing\n");
    return { title: "Project", markdown: remote, data: { revision: requests + 1 } };
  });
  const created = await wire.attach("https://sync.test/project", project);
  await writeFile(created.path, "# First edit\n");
  await assert.rejects(() => wire.sync(created.path, project), /changed during sync/i);
  assert.equal(await readFile(created.path, "utf8"), "# More typing\n");
  assert.equal(remote, "# First edit\n");
  await wire.sync(created.path, project);
  assert.equal(remote, "# More typing\n");
});

test("an edit during the initial upload keeps the local Markdown and registers the created URL", async () => {
  const project = join(testRoot, "new-file-upload-race");
  await mkdir(project);
  await initializeWire(project, "files", "records");
  const path = join(project, "draft.md");
  await writeFile(path, "# Draft\n");
  const wire = createWire(project, async () => { throw new Error("Unexpected fetch"); }, [], async (markdown) => {
    await writeFile(path, "# Still writing\n");
    return { title: "Draft", markdown, url: "https://notion.test/new", data: { revision: 1 } };
  });
  await assert.rejects(() => wire.sync(path, project), /changed during sync/i);
  assert.equal((await wire.showResource(path, project)).urls[0], "https://notion.test/new");
  assert.equal(await readFile(path, "utf8"), "# Still writing\n");
});

test("an unseen remote change is not recorded as the local base when an editor saves or deletes during sync", async () => {
  for (const deletion of [false, true]) {
    const project = join(testRoot, `change-during-pull-${deletion}`);
    await mkdir(project);
    await initializeWire(project, "sqlite", "registry.sqlite3");
    const wire = createSynchronizingWire(project, async (_url, _source, _base, _markdown, path) => {
      if (deletion) await unlink(path);
      else await writeFile(path, "# Local draft\n");
      return { title: "Project", markdown: "# Remote changed too\n", data: { revision: 2 } };
    });
    const created = await wire.attach("https://sync.test/project", project);
    await assert.rejects(() => wire.sync(created.path, project), /changed during sync/i);
    if (deletion) await assert.rejects(() => readFile(created.path), { code: "ENOENT" });
    else assert.equal(await readFile(created.path, "utf8"), "# Local draft\n");
    const stored = await wire.showResource(created.path, project);
    assert.equal(stored.data.find((item) => item.key === "snapshot").value.markdown, "# Remote\n");
  }
});

for (const backend of ["sqlite", "files"]) {
  test(`${backend} migrates an explicit first-tab registration in place, preserves pending edits, and refuses scope collisions`, async () => {
    const project = join(testRoot, `legacy-doc-tab-${backend}`);
    await mkdir(project);
    await initializeWire(project, backend, backend === "files" ? "records" : "registry.sqlite3");
    const registry = await openWireRegistry(project, project);
    const url = "https://docs.google.com/document/d/migration/edit?tab=t.0";
    const source = googleDocsService.parse(new URL(url));
    const id = "google-docs:migration", scoped = id + "#tab=t.0";
    const combined = "# One\n\n# Two\n", firstTab = "# One\n";
    const file = join(project, "Original.md");
    const legacy = await registry.put({
      id, type: "document", identifiers: [{ service: "google-docs", identifier: "migration" }], urls: [url],
      filesystem_links: [{ role: "primary", path: "Original.md", data: { kept: true } }],
      data: [{ namespace: "google-docs", key: "snapshot", value: { document_id: "migration", markdown: combined } },
        { namespace: "private", key: "kept", value: true }], relationships: [],
    });
    let calls = 0;
    const wire = composeWire({
      home: project, filesystem: filesystem(), workspace, fetchInput: {},
      catalog: defineServiceCatalog([{ ...googleDocsService, fetch: async () => { throw new Error("Unexpected download"); },
        synchronize: async (_input, _url, selected, base, markdown) => {
          calls++;
          if (calls === 1) throw new Error("Could not read the tab");
          assert.equal(selected.identifier, source.identifier);
          assert.equal(base.markdown, markdown);
          return { title: "Changed title", markdown: firstTab, data: { document_id: "migration", document_tab: "t.0" } };
        } }]),
      initialization: { backend, registryPath: backend === "files" ? "records" : "registry.sqlite3" },
      now: () => new Date("2026-06-10T12:00:00Z"), open: async () => {},
    });

    await writeFile(file, combined + "Unsaved edit\n");
    for (const target of [url, file]) await assert.rejects(() => wire.sync(target, project), /Copy the local file somewhere safe/);
    await assert.rejects(() => wire.sync(url.split("?")[0], project), /registered to the explicit default tab/);
    assert.deepEqual(await registry.listResources(), [legacy]);
    assert.equal(await readFile(file, "utf8"), combined + "Unsaved edit\n");
    // A genuinely separate registration may have a different URL for the same tab.
    const newer = { ...legacy, id: scoped, identifiers: [{ service: "google-docs", identifier: source.identifier }], urls: [url + "&usp=sharing"],
      filesystem_links: [{ role: "primary", path: "Separate.md", data: {} }] };
    await registry.put(newer);
    await writeFile(join(project, "Separate.md"), "Separate edit\n");
    await writeFile(file, combined);
    for (const target of [file, url, join(project, "Separate.md")]) await assert.rejects(() => wire.sync(target, project), /Two Wire records.*Original.md.*Separate.md/);
    assert.equal(await readFile(file, "utf8"), combined);
    assert.equal(await readFile(join(project, "Separate.md"), "utf8"), "Separate edit\n");
    assert.equal(calls, 0);
    await registry.delete(scoped);

    if (backend === "files") {
      // Crash after publishing the replacement, before unlinking the old record.
      await writeFile(join(project, ".wire", "records", scoped + ".json"), JSON.stringify({ ...legacy, id: scoped, identifiers: newer.identifiers }));
    }
    await assert.rejects(() => wire.sync(backend === "files" ? file : url, project), /Could not read the tab/);
    assert.deepEqual((await registry.get(scoped)).data, legacy.data);
    assert.equal(await readFile(file, "utf8"), combined);
    const migrated = await wire.sync(backend === "files" ? file : url, project);
    assert.equal(migrated.path, file);
    assert.equal(migrated.resource.id, scoped);
    assert.deepEqual(migrated.resource.filesystem_links, legacy.filesystem_links);
    assert.equal(migrated.resource.data.find((entry) => entry.key === "kept").value, true);
    assert.deepEqual((await registry.listResources()).map((item) => item.id), [scoped]);
    assert.equal(await readFile(file, "utf8"), firstTab);
    assert.equal((await wire.sync(backend === "files" ? url : file, project)).path, file);
    assert.equal(calls, 3);
  });
}

test("sync-all invokes service synchronization for every registered resource", async () => {
  const project = join(testRoot, "service-sync-all");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  let calls = 0;
  const wire = createSynchronizingWire(project, async (_url, _source, base) => {
    calls += 1;
    return { title: "Project", markdown: `# Merged ${calls}\n`, data: { revision: base.revision + 1 } };
  });
  await wire.attach("https://sync.test/one", project);
  await wire.attach("https://sync.test/two", project);
  assert.deepEqual((await wire.listResources(project)).map((resource) => ({ id: resource.id, urls: resource.urls })), [
    { id: "sync:one", urls: ["https://sync.test/one"] },
    { id: "sync:two", urls: ["https://sync.test/two"] },
  ]);
  const results = await wire.syncAll(project);
  assert.equal(calls, 2);
  assert.deepEqual(results.map((result) => result.markdown), ["# Merged 1\n", "# Merged 2\n"]);
  assert.deepEqual(results.map((result) => result.summary), [
    { action: "downloaded", added: 0, modified: 1, removed: 0, remote: "https://sync.test/one", local: join(project, "project.md") },
    { action: "downloaded", added: 0, modified: 1, removed: 0, remote: "https://sync.test/two", local: join(project, "project-sync-two.md") },
  ]);
});

test("sync-all records resource failures and continues syncing remaining resources", async () => {
  const project = join(testRoot, "service-sync-all-failures");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const calls = [];
  const wire = createSynchronizingWire(project, async (url, _source, base) => {
    calls.push(url);
    if (url.endsWith("/one")) throw new Error("Remote document disappeared");
    return { title: "Project", markdown: `# Merged ${base.revision + 1}\n`, data: { revision: base.revision + 1 } };
  });
  await wire.attach("https://sync.test/one", project);
  await wire.attach("https://sync.test/two", project);
  const results = await wire.syncAll(project);
  assert.deepEqual(calls, ["https://sync.test/one", "https://sync.test/two"]);
  assert.deepEqual(results.map((result) => result.summary.action), ["failed", "downloaded"]);
  assert.equal(results[0].resource.id, "sync:one");
  assert.equal(results[0].summary.error, "Remote document disappeared");
  assert.equal(results[1].resource.id, "sync:two");
  assert.equal(await readFile(join(project, "project-sync-two.md"), "utf8"), "# Merged 2\n");
});

test("sync-all records object-shaped resource failures readably", async () => {
  const project = join(testRoot, "service-sync-all-object-failures");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const calls = [];
  const wire = createSynchronizingWire(project, async (url, _source, base) => {
    calls.push(url);
    if (url.endsWith("/one")) throw { message: "Remote document disappeared" };
    if (url.endsWith("/two")) throw { error: "Remote returned malformed payload" };
    return { title: "Project", markdown: `# Merged ${base.revision + 1}\n`, data: { revision: base.revision + 1 } };
  });
  await wire.attach("https://sync.test/one", project);
  await wire.attach("https://sync.test/two", project);
  await wire.attach("https://sync.test/three", project);
  const results = await wire.syncAll(project);
  assert.deepEqual(calls, ["https://sync.test/one", "https://sync.test/three", "https://sync.test/two"]);
  assert.deepEqual(results.map((result) => result.summary.action), ["failed", "downloaded", "failed"]);
  assert.equal(results[0].summary.error, "Remote document disappeared");
  assert.equal(results[2].summary.error, "{\"error\":\"Remote returned malformed payload\"}");
  assert.doesNotMatch(results[0].summary.error, /\[object Object\]/);
  assert.doesNotMatch(results[2].summary.error, /\[object Object\]/);
  assert.equal(await readFile(join(project, "project-sync-three.md"), "utf8"), "# Merged 2\n");
});

test("watch two-way syncs debounced file changes and polls", async () => {
  const project = join(testRoot, "watch-two-way");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  await writeFile(join(project, ".wire", "config.json"), `${JSON.stringify({ backend: "sqlite", path: "registry.sqlite3", watch: { mode: "two-way", debounceMs: 5, pollMs: 20 } }, null, 2)}\n`);
  const calls = [];
  const harness = watchHarness();
  const wire = createSynchronizingWire(project, async (_url, _source, base, markdown, markdownPath) => {
    calls.push({ base, markdown, markdownPath });
    return { title: "Project", markdown: `# Merged ${calls.length}\n`, data: { revision: base.revision + 1 } };
  }, harness.capability);
  const created = await wire.attach("https://sync.test/project", project);
  const session = await wire.watch(created.path, project);
  assert.equal(session.path, created.path);
  assert.equal(session.mode, "two-way");
  assert.equal(session.debounceMs, 5);
  assert.equal(session.pollMs, 20);
  assert.deepEqual(harness.fileWatchers.map((watcher) => watcher.path), [created.path]);
  assert.deepEqual(harness.intervals.map((interval) => interval.milliseconds), [20]);
  await writeFile(created.path, "# Local edit\n");
  await harness.triggerFile(created.path);
  await waitUntil(() => calls.length === 1);
  assert.deepEqual(calls[0], { base: { revision: 1, markdown: "# Remote\n" }, markdown: "# Local edit\n", markdownPath: created.path });
  await waitUntil(async () => await readFile(created.path, "utf8") === "# Merged 1\n");
  await harness.triggerFile(created.path);
  await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  assert.equal(calls.length, 1);
  await harness.tick();
  await waitUntil(() => calls.length === 2);
  await waitUntil(async () => await readFile(created.path, "utf8") === "# Merged 2\n");
  session.close();
  await session.closed;
  assert.deepEqual(harness.fileWatchers.map((watcher) => watcher.closed), [true]);
  assert.deepEqual(harness.intervals.map((interval) => interval.closed), [true]);
});

test("watch serializes overlapping poll and edit events and recovers after an interrupted sync", async () => {
  const project = join(testRoot, "watch-overlap");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  await writeFile(join(project, ".wire", "config.json"), JSON.stringify({ backend: "sqlite", path: "registry.sqlite3", watch: { debounceMs: 1 } }));
  const harness = watchHarness();
  const edits = [];
  let releaseFirst;
  const firstRequest = new Promise((resolve) => { releaseFirst = resolve; });
  const wire = createSynchronizingWire(project, async (_url, _source, base, markdown) => {
    edits.push(markdown);
    if (edits.length === 1) await firstRequest;
    return { title: "Project", markdown, data: { revision: base.revision + 1 } };
  }, harness.capability);
  const created = await wire.attach("https://sync.test/project", project);
  const session = await wire.watch(created.path, project);
  try {
    const tick = harness.tick();
    await waitUntil(() => edits.length === 1);
    await writeFile(created.path, "# Next edit\n");
    await harness.triggerFile(created.path);
    const overlapping = [harness.tick(), harness.tick()];
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(edits, ["# Remote\n"]);
    releaseFirst();
    await Promise.all([tick, ...overlapping]);
    assert.deepEqual(edits, ["# Remote\n", "# Next edit\n"]);
    assert.equal(await readFile(created.path, "utf8"), "# Next edit\n");
  } finally {
    releaseFirst();
    session.close();
    await session.closed;
  }
});

test("watch reports a Google Docs conflict location without exposing either version", async (t) => {
  const project = join(testRoot, "watch-doc-conflict");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  const harness = watchHarness(), url = "https://docs.google.com/document/d/doc/edit";
  const warnings = t.mock.method(console, "warn", () => {});
  const rt = {configuration:{}, cookies:{loadSaved:async () => []}, http:{request:async () => new Response("Private web version\n", {headers:{"content-disposition": 'attachment; filename="doc.md"'}})}};
  const wire = createSynchronizingWire(project, async (_url, _source, base, markdown) =>
    googleDocsService.synchronize(rt, url, googleDocsService.parse(new URL(url)), base, markdown), harness.capability);
  const attached = await wire.attach("https://sync.test/project", project);
  const session = await wire.watch(attached.path, project);
  try {
    await writeFile(attached.path, "Private local version\n");
    await harness.tick();
    assert.equal(warnings.mock.callCount(), 1);
    const message = warnings.mock.calls[0].arguments[0];
    assert.match(message, /Wire watch: Google Docs changed remotely and locally\. Local Markdown line 1\./);
    assert.doesNotMatch(message, /private/i);
    assert.equal(await readFile(attached.path, "utf8"), "Private local version\n");
  } finally { session.close(); await session.closed; }
});

test("watch recreates deleted registered Markdown before watching", async () => {
  const project = join(testRoot, "watch-missing-file");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  await writeFile(join(project, ".wire", "config.json"), `${JSON.stringify({ backend: "sqlite", path: "registry.sqlite3", watch: { mode: "two-way", debounceMs: 5, pollMs: 20 } }, null, 2)}\n`);
  const harness = watchHarness();
  let revision = 0;
  let synchronized = false;
  const wire = composeWire({
    home: project,
    fetchInput: {},
    catalog: defineServiceCatalog([defineService({
      name: "sync",
      matches: (url) => url.hostname === "sync.test",
      parse: (url) => ({ service: "sync", identifier: url.pathname.slice(1), type: "project" }),
      fetch: async () => {
        revision += 1;
        return { title: "Project", markdown: `# Remote ${revision}\n`, data: { revision } };
      },
      synchronize: async () => {
        synchronized = true;
        return { title: "Project", markdown: "# Wrong\n", data: {} };
      },
    })]),
    filesystem: filesystem(),
    workspace,
    initialization: { backend: "sqlite", registryPath: "registry.sqlite3" },
    watch: harness.capability,
    now: () => new Date("2026-06-10T12:00:00.000Z"),
    open: async () => {},
  });
  const created = await wire.attach("https://sync.test/project", project);
  await unlink(created.path);
  const session = await wire.watch(created.path, project);
  assert.equal(await readFile(created.path, "utf8"), "# Remote 2\n");
  assert.equal(synchronized, false);
  assert.deepEqual(harness.fileWatchers.map((watcher) => watcher.path), [created.path]);
  session.close();
  await session.closed;
});

test("watch download mode uses polling without local file watchers", async () => {
  const project = join(testRoot, "watch-download");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  await writeFile(join(project, ".wire", "config.json"), `${JSON.stringify({ backend: "sqlite", path: "registry.sqlite3", watch: { mode: "download", debounceMs: 5, pollMs: 10 } }, null, 2)}\n`);
  let revision = 0;
  let synchronized = false;
  const harness = watchHarness();
  const wire = composeWire({
    home: project,
    fetchInput: {},
    catalog: defineServiceCatalog([defineService({
      name: "sync",
      matches: (url) => url.hostname === "sync.test",
      parse: (url) => ({ service: "sync", identifier: url.pathname.slice(1), type: "project" }),
      fetch: async () => {
        revision += 1;
        return { title: "Project", markdown: `# Remote ${revision}\n`, data: { revision } };
      },
      synchronize: async () => {
        synchronized = true;
        return { title: "Project", markdown: "# Wrong\n", data: {} };
      },
    })]),
    filesystem: filesystem(),
    workspace,
    initialization: { backend: "sqlite", registryPath: "registry.sqlite3" },
    watch: harness.capability,
    now: () => new Date("2026-06-10T12:00:00.000Z"),
    open: async () => {},
  });
  const created = await wire.attach("https://sync.test/project", project);
  const session = await wire.watch(created.path, project);
  assert.equal(session.mode, "download");
  assert.deepEqual(harness.fileWatchers, []);
  assert.deepEqual(harness.intervals.map((interval) => interval.milliseconds), [10]);
  await writeFile(created.path, "# Local edit\n");
  await harness.tick();
  await waitUntil(() => revision === 2);
  assert.equal(await readFile(created.path, "utf8"), "# Remote 2\n");
  assert.equal(synchronized, false);
  session.close();
  await session.closed;
});

test("watch download mode recreates deleted registered Markdown without synchronization", async () => {
  const project = join(testRoot, "watch-download-missing-file");
  await mkdir(project);
  await initializeWire(project, "sqlite", "registry.sqlite3");
  await writeFile(join(project, ".wire", "config.json"), `${JSON.stringify({ backend: "sqlite", path: "registry.sqlite3", watch: { mode: "download", debounceMs: 5, pollMs: 10 } }, null, 2)}\n`);
  let revision = 0;
  let synchronized = false;
  const harness = watchHarness();
  const wire = composeWire({
    home: project,
    fetchInput: {},
    catalog: defineServiceCatalog([defineService({
      name: "sync",
      matches: (url) => url.hostname === "sync.test",
      parse: (url) => ({ service: "sync", identifier: url.pathname.slice(1), type: "project" }),
      fetch: async () => {
        revision += 1;
        return { title: "Project", markdown: `# Remote ${revision}\n`, data: { revision } };
      },
      synchronize: async () => {
        synchronized = true;
        return { title: "Project", markdown: "# Wrong\n", data: {} };
      },
    })]),
    filesystem: filesystem(),
    workspace,
    initialization: { backend: "sqlite", registryPath: "registry.sqlite3" },
    watch: harness.capability,
    now: () => new Date("2026-06-10T12:00:00.000Z"),
    open: async () => {},
  });
  const created = await wire.attach("https://sync.test/project", project);
  await unlink(created.path);
  const session = await wire.watch(created.path, project);
  assert.equal(await readFile(created.path, "utf8"), "# Remote 2\n");
  assert.equal(synchronized, false);
  assert.deepEqual(harness.fileWatchers, []);
  session.close();
  await session.closed;
});

test("moving a workspace preserves registry and document resolution", async () => {
  for (const backend of ["sqlite", "files"]) {
    const original = join(testRoot, `portable-${backend}-original`);
    const moved = join(testRoot, `portable-${backend}-moved`);
    await mkdir(join(original, "docs"), { recursive: true });
    await initializeWire(original, backend, backend === "sqlite" ? "registry.sqlite3" : "records");
    let revision = 0;
    const fetches = async () => {
      revision += 1;
      return { title: "Portable", markdown: `# Revision ${revision}\n`, data: { revision } };
    };
    const originalWire = createWire(original, fetches);
    const created = await originalWire.attach("https://notion.test/portable", join(original, "docs"));
    assert.deepEqual(created.resource.filesystem_links, [{ path: "docs/portable.md", role: "primary", data: { format: "markdown" } }]);
    await rename(original, moved);
    const opened = [];
    const movedWire = createWire(moved, fetches, opened);
    const movedPath = join(moved, "docs", "portable.md");
    assert.equal((await movedWire.showResource(movedPath, moved)).id, "notion:portable");
    const synced = await movedWire.sync("notion:portable", moved);
    assert.equal(synced.path, movedPath);
    assert.equal(await readFile(movedPath, "utf8"), "# Revision 2\n");
    assert.deepEqual(synced.resource.filesystem_links, [{ path: "docs/portable.md", role: "primary", data: { format: "markdown" } }]);
    assert.equal((await movedWire.openResource("docs/portable.md", moved)).id, "notion:portable");
    assert.deepEqual(opened, ["https://notion.test/portable"]);
  }
});

test("show, resolve, sync, and open support URL, path, and id", async () => {
  const project = join(testRoot, "resolve-open");
  await mkdir(project);
  const opened = [];
  const wire = createWire(project, async () => ({ title: "Page", markdown: "# Page\n", data: {} }), opened);
  const created = await wire.attach("https://notion.test/page", project);
  assert.equal((await wire.showResource("https://notion.test/page", project)).id, "notion:page");
  assert.equal((await wire.showResource(created.path, project)).id, "notion:page");
  assert.equal((await wire.showResource("notion:page", project)).id, "notion:page");
  assert.equal((await wire.sync("notion:page", project)).path, created.path);
  assert.equal((await wire.openResource(created.path, project)).id, "notion:page");
  assert.deepEqual(opened, ["https://notion.test/page"]);
});

test("path resolution rejects shared and missing registry paths", async () => {
  for (const backend of ["sqlite", "files"]) {
    const project = join(testRoot, `resolve-ambiguous-${backend}`);
    await mkdir(project);
    await initializeWire(project, backend, backend === "sqlite" ? "registry.sqlite3" : "records");
    const wire = createWire(project, async () => ({ title: "Shared", markdown: "# Shared\n", data: {} }));
    const first = await wire.attach("https://notion.test/one", project);
    const second = await wire.attach("https://slack.test/two", project);
    const registry = await openWireRegistry(project, project);
    await registry.put({ ...second.resource, filesystem_links: first.resource.filesystem_links });
    await assert.rejects(() => wire.showResource(first.path, project), /Ambiguous resource path shared\.md: notion:one, slack:two\. Use a resource id or URL\./);
    assert.equal((await wire.showResource("notion:one", project)).id, "notion:one");
    assert.equal((await wire.showResource("https://slack.test/two", project)).id, "slack:two");
    await assert.rejects(() => wire.showResource("missing.md", project), /Resource path not found: missing\.md/);
    await writeFile(join(project, "missing.md"), "# Missing\n");
    await assert.rejects(() => wire.showResource("missing.md", project), /Resource path is not registered: missing\.md/);
    const subdir = join(project, "subdir");
    await mkdir(subdir);
    await assert.rejects(() => wire.showResource("missing.md", subdir), /Resource path not found: missing\.md/);
    const absoluteMissing = join(subdir, "missing.md");
    await assert.rejects(() => wire.showResource(absoluteMissing, subdir), (error) => {
      assert.equal(error.message, `Resource path not found: ${absoluteMissing}`);
      return true;
    });
    await assert.rejects(() => wire.showResource("https://notion.test/missing", project), /Resource URL not found: https:\/\/notion\.test\/missing/);
    await assert.rejects(() => wire.showResource("missing:id", project), /Resource not found: missing:id/);
  }
});

test("init uses only explicit initialization arguments", async () => {
  const project = join(testRoot, "explicit-init");
  await mkdir(project);
  const wire = createWire(project, async () => ({ title: "unused", markdown: "", data: {} }));
  assert.deepEqual(await wire.init(project, "files", "records"), { root: join(project, ".wire"), backend: "files", path: join(project, ".wire", "records"), created: true });
});

test("materialize runs after choosing the local path and receives the stored snapshot", async () => {
  const project = join(testRoot, "materialize");
  await mkdir(project, { recursive: true });
  const calls = [];
  const wire = composeWire({
    home: project,
    fetchInput: {},
    catalog: defineServiceCatalog([defineService({
      name: "notion",
      matches: (url) => url.hostname === "assets.test",
      parse: () => ({ service: "notion", identifier: "page", type: "document" }),
      fetch: async () => ({ title: "Assets", markdown: "# Assets\n\nRemote", data: {} }),
      materialize: async (_input, document, path, previous) => {
        calls.push({ path, previous });
        return { ...document, markdown: "# Assets\n\nLocal", data: { localized: true } };
      },
    })]),
    filesystem: filesystem(), workspace,
    initialization: { backend: "sqlite", registryPath: "registry.sqlite3" },
    now: () => new Date("2026-06-10T12:00:00.000Z"),
  });
  const first = await wire.attach("https://assets.test/page", project);
  assert.equal(await readFile(first.path, "utf8"), "# Assets\n\nLocal");
  assert.deepEqual(calls[0], { path: first.path, previous: undefined });
  await wire.attach("https://assets.test/page", project);
  assert.equal(calls[1].previous.localized, true);
  assert.equal(calls[1].previous.markdown, "# Assets\n\nLocal");
  await wire.detach(first.path, project);
  assert.equal(await readFile(first.path, "utf8"), "# Assets\n\nLocal");
});
