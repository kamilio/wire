import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { WireMergeConflict } from "wire-core";
import { PdfDocument } from "@poe-platform/safe-bash/pdf-ast";
import { pdfMarkdown } from "../dist/adapters/drive-pdf.js";

import {
  buildNotionCreateOperations,
  diffNotionBlockTrees,
  fetchNotionDocument,
  lookupNotionUsers,
  searchNotion,
  shareNotionWithOrg,
  notionBlockContentHash,
  notionService,
  parseNotionMarkdown,
  previewNotionDocument,
  renderNotionTreeToMarkdown,
  sidecarBlocksFromNotionTree,
  synchronizeNotionDocument,
} from "../dist/index.js";

let nextId = 1;
const notionSource = { service: "notion", identifier: "34e199a9a61f8012acf4f79101bae370", type: "document" };

function id() {
  const value = String(nextId).padStart(12, "0");
  nextId += 1;
  return `00000000-0000-4000-8000-${value}`;
}

function treeBlock(block) {
  if (block.type === "divider") return { type: "divider", alive: true, content: [] };
  if (block.type === "code") return { type: "code", properties: { title: [[block.content]], language: [[block.properties.language]] }, alive: true, content: [] };
  if (block.type === "to_do") return { type: "to_do", properties: { title: block.rich_text, checked: [[block.properties.checked ? "Yes" : "No"]] }, alive: true, content: [] };
  if (block.type === "embed") return { type: "embed", properties: { source: [[block.properties.source]] }, format: block.properties.format, file_ids: [block.properties.source.split(":")[1]], alive: true, content: [] };
  if (block.type === "image") return { type: "image", properties: { source: [[block.properties.source]], alt_text: [[block.properties.alt_text]], ...(block.properties.caption === undefined ? {} : { caption: block.properties.caption }) }, alive: true, content: [] };
  if (block.type === "table") return { type: "table", properties: {}, format: { table_block_column_order: block.properties.column_ids, table_block_column_header: block.properties.has_header, table_block_row_header: block.properties.has_row_header }, alive: true, content: [] };
  if (block.type === "table_row") return { type: "table_row", properties: block.properties.cells, alive: true, content: [] };
  if (block.type === "callout") return { type: "callout", properties: { title: block.rich_text }, ...(block.properties.format === undefined ? {} : { format: block.properties.format }), alive: true, content: [] };
  if (block.type === "column_list" || block.type === "transclusion_container") return { type: block.type, properties: {}, alive: true, content: [] };
  if (block.type === "column") return { type: "column", properties: {}, ...(block.properties.format === undefined ? {} : { format: block.properties.format }), alive: true, content: [] };
  if (block.type === "toggle") return { type: "text", properties: { title: block.rich_text }, format: { toggleable: true }, alive: true, content: [] };
  return { type: block.type, properties: { title: block.rich_text }, alive: true, content: [] };
}

function remoteTree(markdown, title = "Test page") {
  nextId = 1;
  const roots = [];
  const stack = [{ indent: -1, children: roots, id: "page" }];
  for (const block of parseNotionMarkdown(markdown)) {
    const node = { id: id(), block: treeBlock(block), children: [] };
    while (stack[stack.length - 1].indent >= block.indent) stack.pop();
    stack[stack.length - 1].children.push(node);
    if (["bulleted_list", "numbered_list", "to_do", "quote", "callout", "toggle", "table", "page", "column_list", "column", "transclusion_container"].includes(block.type)) stack.push({ indent: block.indent, children: node.children, id: node.id });
  }
  return { id: "34e199a9-a61f-8012-acf4-f79101bae370", block: { type: "page", properties: { title: [[title]] }, version: 1, last_edited_time: 1000, alive: true, content: [] }, children: roots };
}

function body(markdown) {
  return markdown.includes("\n\n") ? markdown.slice(markdown.indexOf("\n\n") + 2) : "";
}

function notionRuntime(page, submitted) {
  const blockMap = {};
  const visit = (node) => {
    blockMap[node.id] = { value: { value: { ...node.block, id: node.id, content: node.children.map((child) => child.id), space_id: "space" } } };
    for (const child of node.children) visit(child);
  };
  visit(page);
  return {
    http: { request: async (input, init) => {
      const path = String(input).split("/api/v3/")[1];
      if (path === undefined) return new Response("{}", { headers: { "content-type": "application/json" } });
      assert.equal(init.headers["user-agent"], "Mozilla/5.0");
      assert.equal(init.headers["notion-client-version"], "23.13.0.4595");
      const bodyValue = JSON.parse(init.body);
      if (path === "getActivityLog") return Response.json({ recordMap: {}, activityIds: [] });
      if (path === "getSpaces") return Response.json({ user: { space_view: { view: { spaceId: "space" } } } });
      if (path === "getRecordValues") return Response.json({ results: bodyValue.requests.map(({ id }) => ({ value: blockMap[id].value.value })) });
      if (path === "saveTransactionsFanout") {
        for (const operation of bodyValue.transactions[0].operations) {
          if (operation.command === "setPermissionItem") {
            blockMap[operation.pointer.id].value.value.permissions.push(operation.args);
          }
          if (operation.path[0] === "properties") {
            assert.equal(operation.command, "updateBlockPropertyValue", "Block property value updates must use high-level property operations");
            assert.equal(operation.args.primitiveOp.command, "set");
          }
        }
        submitted.push(bodyValue.transactions[0].operations);
        return Response.json({ ok: true });
      }
      throw new Error(path);
    } },
    clock: { now: () => new Date("2026-06-10T12:00:00.000Z"), timezone: (name) => new Intl.DateTimeFormat("en-US", { timeZone: name }) },
    cookies: { load: async () => [{ name: "notion_user_id", value: "user" }, { name: "token_v2", value: "token" }], loadSaved: async () => [{ name: "notion_user_id", value: "user" }, { name: "token_v2", value: "token" }], metadata: async () => ({}), delete: async () => {} },
  };
}

test("Notion previews preserve page icons in JSON metadata", async () => {
  const page = remoteTree("Body");
  const url = `https://www.notion.so/${notionSource.identifier}`;
  for (const icon of ["🔥", "https://example.com/icon.png?size=32", "notion://custom_emoji/space/emoji"]) {
    page.block.format = { page_icon: icon };
    const preview = await previewNotionDocument(notionRuntime(page, []), url, notionSource, pdfMarkdown);
    assert.equal(preview.data.icon, icon);
    assert.equal(preview.markdown.includes(icon), false);
  }
  delete page.block.format;
  assert.equal((await fetchNotionDocument(notionRuntime(page, []), url, notionSource)).data.icon, undefined);
});

test("Notion upload sets the icon on the new page block", async () => {
  const submitted = [];
  const icon = "notion://custom_emoji/space/emoji";
  const result = await notionService.upload(notionRuntime(remoteTree(""), submitted), "# New page\n\nBody", "/workspace/page.md", icon);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0][0].args.type, "page");
  assert.deepEqual(submitted[0][1], {
    pointer: submitted[0][0].pointer,
    path: ["format", "page_icon"], command: "set", args: icon,
  });
  assert.equal(result.data.icon, icon);
});

test("Notion sync sets only page_icon and preserves it when omitted", async () => {
  const page = remoteTree("Old body", "Root");
  const submitted = [];
  const icon = "https://example.com/icon.png?size=32";
  page.block.format = { page_icon: "🔥", page_full_width: true };
  const runtime = notionRuntime(page, submitted);
  const url = `https://www.notion.so/${notionSource.identifier}`;
  const base = await fetchNotionDocument(runtime, url, notionSource);
  const preserved = await synchronizeNotionDocument(runtime, url, notionSource, base.data, base.markdown.replace("Old body", "New body"), "/workspace/page.md");
  assert.equal(preserved.data.icon, "🔥");
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].some(op => op.pointer.id === page.id && op.path[0] === "format"), false);
  const updated = await synchronizeNotionDocument(runtime, url, notionSource, base.data, base.markdown, "/workspace/page.md", undefined, false, undefined, icon);
  assert.equal(updated.data.icon, icon);
  assert.deepEqual(submitted[1], [{
    pointer: { table: "block", id: page.id, spaceId: "space" },
    path: ["format", "page_icon"], command: "set", args: icon,
  }]);
  await synchronizeNotionDocument(runtime, url, notionSource, base.data, base.markdown, "/workspace/page.md", undefined, false, undefined, "🔥");
  assert.equal(submitted.length, 2);
});

test("org sharing grants workspace view only and preserves existing grants on repeat", async () => {
  const page = remoteTree("");
  const owner = { type: "user_permission", user_id: "owner", role: "editor" };
  const reader = { type: "space_permission", role: "reader" };
  page.block.permissions = [owner];
  const submitted = [];
  const runtime = notionRuntime(page, submitted);
  await shareNotionWithOrg(runtime, notionSource.identifier);
  await shareNotionWithOrg(runtime, notionSource.identifier);
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0], [{ pointer: { table: "block", id: page.id, spaceId: "space" },
    path: ["permissions"], command: "setPermissionItem", args: reader }]);
  assert.deepEqual(page.block.permissions, [owner, reader]);
  page.block.permissions[1] = { type: "space_permission", role: "editor" };
  await shareNotionWithOrg(runtime, notionSource.identifier);
  assert.equal(submitted.length, 1);
});

test("notion parser, renderer, and content hashes cover supported Markdown tooling", () => {
  const cases = [
    "# Heading\n\n## Subheading\n\n### Small heading",
    "plain **bold** *italic* ~~strike~~ `code` [link](https://example.com)",
    "- bullet\n  - nested",
    "1. one\n2. two",
    "- [x] done\n- [ ] todo",
    "> quoted **text**",
    "> parent\n  nested child",
    "```Ruby\nputs(1)\n```",
    "---",
    "![diagram](https://example.com/diagram.png)",
    ":::to-do\n:::checked true\n\n  Details\n:::",
    ":::callout\n**Careful**\n  child paragraph\n:::",
    ":::toggle\n*Details*\n  - child item\n:::",
    ":::equation\nE=mc^2\n:::",
    ":::page\nChild page\n  child paragraph\n:::",
    ":::columns\n  :::column\n  0.5\n    Left\n  :::\n  :::column\n    Right\n  :::\n:::",
    ":::synced\n  Synced child\n:::",
    "| Name | Status |\n|---|---|\n| **Alpha** | [ready](https://example.com) |",
  ];
  for (const markdown of cases) {
    const tree = remoteTree(markdown);
    const rendered = renderNotionTreeToMarkdown(tree);
    const reparsed = remoteTree(body(rendered));
    assert.deepEqual(
      sidecarBlocksFromNotionTree(reparsed).map((block) => [block.path, block.type, block.hash]),
      sidecarBlocksFromNotionTree(tree).map((block) => [block.path, block.type, block.hash]),
      markdown,
    );
  }
  const boldFirst = { type: "text", properties: { title: [["Scope: ", [["b"]]], ["body"]] } };
  const boldSecond = parseNotionMarkdown("**Scope:** body")[0];
  assert.equal(notionBlockContentHash(boldFirst), notionBlockContentHash(boldSecond));
});

test("notion renderer omits missing column ratios", () => {
  const markdown = renderNotionTreeToMarkdown({ id: "page", block: { type: "page", properties: { title: [["Root"]] } }, children: [
    { id: "columns", block: { type: "column_list" }, children: [
      { id: "column", block: { type: "column", format: {} }, children: [
        { id: "text", block: { type: "text", properties: { title: [["Inside"]] } }, children: [] },
      ] },
    ] },
  ] });
  assert.equal(markdown.includes("undefined"), false);
  assert.match(markdown, /Inside/);
});

test("notion empty text blocks round-trip without deletion", () => {
  const remote = { id: "page", block: { type: "page", properties: { title: [["Root"]] }, alive: true }, children: [
    { id: "empty", block: { type: "text", properties: { title: [] }, alive: true }, children: [] },
    { id: "after", block: { type: "text", properties: { title: [["After"]] }, alive: true }, children: [] },
  ] };
  const markdown = renderNotionTreeToMarkdown(remote);
  const local = parseNotionMarkdown(body(markdown));
  assert.match(markdown, /:::text\n:::/);
  assert.deepEqual(local.map((block) => [block.type, block.content]), [["text", ""], ["text", "After"]]);
  assert.deepEqual(diffNotionBlockTrees(remote, local, sidecarBlocksFromNotionTree(remote), { spaceId: "space", userId: "user", currentTime: 1700000000000 }), { operations: [], summary: { inserted: 0, updated: 0, deleted: 0, moved: 0 } });
});

test("notion multiline list titles round-trip without child text splits", () => {
  const bullet = { type: "bulleted_list", properties: { title: [["line one\nline two"]] } };
  const numbered = { type: "numbered_list", properties: { title: [["one\ntwo"]] } };
  const todo = { type: "to_do", properties: { title: [["task\ndetail"]], checked: [["Yes"]] } };
  const markdown = renderNotionTreeToMarkdown({ id: "page", block: { type: "page", properties: { title: [["Root"]] } }, children: [
    { id: "bullet", block: bullet, children: [] },
    { id: "numbered", block: numbered, children: [] },
    { id: "todo", block: todo, children: [] },
  ] });
  const parsed = parseNotionMarkdown(body(markdown));
  assert.deepEqual(parsed.map((block) => [block.type, block.content, block.indent]), [
    ["bulleted_list", "line one\nline two", 0],
    ["numbered_list", "one\ntwo", 0],
    ["to_do", "task\ndetail", 0],
  ]);
  assert.equal(notionBlockContentHash(bullet), notionBlockContentHash(parsed[0]));
  assert.equal(notionBlockContentHash(numbered), notionBlockContentHash(parsed[1]));
  assert.equal(notionBlockContentHash(todo), notionBlockContentHash(parsed[2]));
});

test("notion text syntax literals and multiline quotes round-trip without rewritten blocks", () => {
  const remote = { id: "page", block: { type: "page", properties: { title: [["Root"]] }, alive: true }, children: [
    { id: "hash", block: { type: "text", properties: { title: [["# literal heading"]] }, alive: true }, children: [] },
    { id: "dash", block: { type: "text", properties: { title: [["- literal bullet"]] }, alive: true }, children: [] },
    { id: "number", block: { type: "text", properties: { title: [["1. literal number"]] }, alive: true }, children: [] },
    { id: "code", block: { type: "text", properties: { title: [["literal `backticks`"]] }, alive: true }, children: [] },
    { id: "quote", block: { type: "quote", properties: { title: [["first line\n# not heading\n- not bullet"]] }, alive: true }, children: [] },
  ] };
  const markdown = renderNotionTreeToMarkdown(remote);
  const local = parseNotionMarkdown(body(markdown));
  assert.match(markdown, /\\# literal heading/);
  assert.match(markdown, /\\- literal bullet/);
  assert.match(markdown, /literal \\`backticks\\`/);
  assert.match(markdown, /> \\# not heading/);
  assert.deepEqual(diffNotionBlockTrees(remote, local, sidecarBlocksFromNotionTree(remote), { spaceId: "space", userId: "user", currentTime: 1700000000000 }), { operations: [], summary: { inserted: 0, updated: 0, deleted: 0, moved: 0 } });
});

test("notion nested text under lists round-trips as a child block", () => {
  const remote = { id: "page", block: { type: "page", properties: { title: [["Root"]] }, alive: true }, children: [
    { id: "bullet", block: { type: "bulleted_list", properties: { title: [["Parent"]] }, alive: true }, children: [
      { id: "child", block: { type: "text", properties: { title: [["Child text"]] }, alive: true }, children: [] },
    ] },
  ] };
  const markdown = renderNotionTreeToMarkdown(remote);
  const reparsed = remoteTree(body(markdown), "Root");
  assert.match(markdown, /  :::text\n  Child text\n  :::/);
  assert.deepEqual(
    sidecarBlocksFromNotionTree(reparsed).map((block) => [block.path, block.type, block.hash]),
    sidecarBlocksFromNotionTree(remote).map((block) => [block.path, block.type, block.hash]),
  );
});

test("notion opaque fallback blocks round-trip without text conversion", () => {
  const remote = { id: "page", block: { type: "page", properties: { title: [["Root"]] }, alive: true }, children: [
    { id: "bookmark", block: { type: "bookmark", properties: { title: [["Link"]], link: [["https://example.com"]] }, alive: true }, children: [] },
    { id: "database", block: { type: "collection_view", format: { collection_pointer: { id: "collection", spaceId: "space" } }, alive: true }, children: [] },
  ] };
  const markdown = renderNotionTreeToMarkdown(remote);
  const local = parseNotionMarkdown(body(markdown));
  assert.equal(markdown.includes(":::notion-opaque"), true);
  assert.equal(markdown.includes(":::notion-format"), true);
  assert.deepEqual(local.map((block) => block.type), ["bookmark", "collection_view"]);
  assert.deepEqual(diffNotionBlockTrees(remote, local, sidecarBlocksFromNotionTree(remote), { spaceId: "space", userId: "user", currentTime: 1700000000000 }), { operations: [], summary: { inserted: 0, updated: 0, deleted: 0, moved: 0 } });
});

test("notion parser ignores one-column table separators", () => {
  const blocks = parseNotionMarkdown("| only cell |\n| --- |");
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, "table");
  assert.equal(blocks[1].type, "table_row");
  assert.deepEqual(Object.keys(blocks[1].properties.cells), ["column_0"]);
});

test("notion table cells preserve literal br tags", () => {
  const columns = ["column_0", "column_1"];
  const row = { id: "row", block: { type: "table_row", properties: { column_0: [["literal <br> tag"]], column_1: [["B"]] } }, children: [] };
  const markdown = renderNotionTreeToMarkdown({ id: "page", block: { type: "page", properties: { title: [["Root"]] } }, children: [
    { id: "table", block: { type: "table", format: { table_block_column_order: columns, table_block_column_header: true, table_block_row_header: false } }, children: [row] },
  ] });
  const parsed = parseNotionMarkdown(body(markdown))[1];
  assert.equal(markdown.includes("\\<br>"), true);
  assert.equal(notionBlockContentHash(row.block, columns), notionBlockContentHash(parsed, columns));
});

test("notion code blocks preserve meaningful indentation", () => {
  const block = { type: "code", properties: { title: [["def f():\n    return 1"]], language: [["Python"]] } };
  const markdown = renderNotionTreeToMarkdown({ id: "page", block: { type: "page", properties: { title: [["Root"]] } }, children: [
    { id: "code", block, children: [] },
  ] });
  const parsed = parseNotionMarkdown(body(markdown))[0];
  assert.equal(notionBlockContentHash(block), notionBlockContentHash(parsed));
});

test("Notion Mermaid blocks default to diagram preview without changing ordinary code blocks", () => {
  for (const language of ["mermaid", "javascript"]) {
    const blocks = parseNotionMarkdown("```" + language + "\nflowchart TB\n  A --> B\n```");
    const created = buildNotionCreateOperations(blocks, "page", "space", "user", 0, id);
    const block = created.operations.find(operation => operation.path.length === 0).args;
    assert.deepEqual(block.format, language === "mermaid" ? { code_preview_format: "preview" } : undefined);
  }
});

test("Notion Mermaid edits retain the selected display and default conversions to preview", () => {
  const markdown = "```mermaid\nflowchart TB\n  A --> B\n```";
  const ambient = { spaceId: "space", userId: "user", currentTime: 0 };
  for (const format of [{ code_preview_format: "preview", code_wrap: true }, { code_preview_format: "code" }]) {
    const remote = remoteTree(markdown);
    remote.children[0].block.format = format;
    const diff = diffNotionBlockTrees(remote, parseNotionMarkdown(markdown.replace("A --> B", "A --> C")), [], ambient);
    assert.equal(diff.summary.updated, 1);
    assert.equal(diff.operations.some(operation => operation.path[0] === "format"), false);
  }
  for (const source of ["Old diagram", "```text\nOld diagram\n```"]) {
    const remote = remoteTree(source);
    const diff = diffNotionBlockTrees(remote, parseNotionMarkdown(markdown), [], ambient);
    assert.deepEqual(diff.operations.find(operation => operation.path[0] === "format").args, { code_preview_format: "preview" });
  }
});

test("notion table header settings do not create Markdown-only sync updates", () => {
  const columns = ["column_0", "column_1"];
  const remote = { id: "page", block: { type: "page", properties: { title: [["Root"]] }, alive: true }, children: [
    { id: "table", block: { type: "table", format: { table_block_column_order: columns, table_block_column_header: false, table_block_row_header: true }, alive: true }, children: [
      { id: "row", block: { type: "table_row", properties: { column_0: [["A"]], column_1: [["B"]] }, alive: true }, children: [] },
    ] },
  ] };
  const local = parseNotionMarkdown(body(renderNotionTreeToMarkdown(remote)));
  assert.deepEqual(diffNotionBlockTrees(remote, local, sidecarBlocksFromNotionTree(remote), { spaceId: "space", userId: "user", currentTime: 1700000000000 }), { operations: [], summary: { inserted: 0, updated: 0, deleted: 0, moved: 0 } });
});

test("notion table rows map local positional cells onto remote column ids", () => {
  const columns = ["first-random", "second-random"];
  const remote = { id: "page", block: { type: "page", properties: { title: [["Root"]] }, alive: true }, children: [
    { id: "table", block: { type: "table", format: { table_block_column_order: columns, table_block_column_header: true, table_block_row_header: false }, alive: true }, children: [
      { id: "row", block: { type: "table_row", properties: { "first-random": [["A"]], "second-random": [["B"]] }, alive: true }, children: [] },
    ] },
  ] };
  const local = parseNotionMarkdown(body(renderNotionTreeToMarkdown(remote)).replace("| A | B |", "| A | C |"));
  const diff = diffNotionBlockTrees(remote, local, sidecarBlocksFromNotionTree(remote), { spaceId: "space", userId: "user", currentTime: 1700000000000 });
  assert.deepEqual(diff.summary, { inserted: 0, updated: 1, deleted: 0, moved: 0 });
  assert.deepEqual(diff.operations.filter((operation) => operation.path[0] === "properties"), [
    { pointer: { table: "block", id: "row", spaceId: "space" }, path: ["properties", "second-random"], command: "updateBlockPropertyValue", args: { primitiveOp: { command: "set", args: [["C"]] } } },
  ]);
});

test("notion diff replaces a remote table with local text in the same position", () => {
  const columns = ["first-random", "second-random"];
  const remote = { id: "page", block: { type: "page", properties: { title: [["Root"]] }, alive: true }, children: [
    { id: "table", block: { type: "table", format: { table_block_column_order: columns, table_block_column_header: true, table_block_row_header: false }, alive: true }, children: [
      { id: "row", block: { type: "table_row", properties: { "first-random": [["A"]], "second-random": [["B"]] }, alive: true }, children: [] },
    ] },
  ] };
  const local = parseNotionMarkdown("- one\n- two\n");
  const diff = diffNotionBlockTrees(remote, local, sidecarBlocksFromNotionTree(remote), { spaceId: "space", userId: "user", currentTime: 1700000000000 });
  assert.ok(diff.operations.length > 0);
  const reverse = diffNotionBlockTrees({ id: "page", block: remote.block, children: [{ id: "text", block: { type: "text", properties: { title: [["one"]] }, alive: true }, children: [] }] }, parseNotionMarkdown(body(renderNotionTreeToMarkdown(remote))), [], { spaceId: "space", userId: "user", currentTime: 1700000000000 });
  assert.ok(reverse.operations.length > 0);
});

test("notion table column growth preserves remote column ids", () => {
  const columns = ["first-random", "second-random"];
  const remote = { id: "page", block: { type: "page", properties: { title: [["Root"]] }, alive: true }, children: [
    { id: "table", block: { type: "table", format: { table_block_column_order: columns, table_block_column_header: true, table_block_row_header: false }, alive: true }, children: [
      { id: "row", block: { type: "table_row", properties: { "first-random": [["A"]], "second-random": [["B"]] }, alive: true }, children: [] },
    ] },
  ] };
  const local = parseNotionMarkdown("| A | B | C |\n| --- | --- | --- |");
  const diff = diffNotionBlockTrees(remote, local, sidecarBlocksFromNotionTree(remote), { spaceId: "space", userId: "user", currentTime: 1700000000000 });
  const columnUpdate = diff.operations.find((operation) => operation.pointer.id === "table" && operation.path.join("/") === "format");
  const cellUpdate = diff.operations.find((operation) => operation.pointer.id === "row" && operation.path[0] === "properties" && operation.path[1] !== "first-random" && operation.path[1] !== "second-random");

  assert.deepEqual(diff.summary, { inserted: 0, updated: 2, deleted: 0, moved: 0 });
  assert.deepEqual(columnUpdate.args.table_block_column_order.slice(0, 2), ["first-random", "second-random"]);
  assert.deepEqual(cellUpdate.path, ["properties", columnUpdate.args.table_block_column_order[2]]);
  assert.deepEqual(cellUpdate.args.primitiveOp.args, [["C"]]);
});

test("notion links preserve urls containing parentheses", () => {
  const block = { type: "text", properties: { title: [["spec", [["a", "https://example.com/a(b)"]]]] } };
  assert.equal(notionBlockContentHash(block), notionBlockContentHash(parseNotionMarkdown("[spec](https://example.com/a(b))")[0]));
});

test("notion images preserve bracketed alt text", () => {
  const block = { type: "image", properties: { alt_text: [["diagram [v2]"]], source: [["https://example.com/a.png"]] } };
  const markdown = renderNotionTreeToMarkdown({ id: "page", block: { type: "page", properties: { title: [["Root"]] } }, children: [
    { id: "image", block, children: [] },
  ] });
  const parsed = parseNotionMarkdown(body(markdown))[0];
  assert.equal(notionBlockContentHash(block), notionBlockContentHash(parsed));
});

test("an image without Notion alt text previews and syncs unchanged", () => {
  const remote = remoteTree("![](https://example.com/image.png)");
  delete remote.children[0].block.properties.alt_text;
  const markdown = body(renderNotionTreeToMarkdown(remote));
  assert.equal(markdown.trim(), "![](https://example.com/image.png)");
  const sidecar = sidecarBlocksFromNotionTree(remote);
  const diff = diffNotionBlockTrees(remote, parseNotionMarkdown(markdown), sidecar, { spaceId: "space", userId: "user", currentTime: 1700000000000 });
  assert.deepEqual(diff.operations, []);
});

test("notion linked text preserves nested marks", () => {
  const block = { type: "text", properties: { title: [["Important", [["a", "https://example.com"], ["b"]]]] } };
  const markdown = renderNotionTreeToMarkdown({ id: "page", block: { type: "page", properties: { title: [["Root"]] } }, children: [
    { id: "text", block, children: [] },
  ] });
  const parsed = parseNotionMarkdown(body(markdown))[0];
  assert.equal(notionBlockContentHash(block), notionBlockContentHash(parsed));
});

test("notion combined inline marks round-trip through Markdown", () => {
  const block = { type: "text", properties: { title: [["both", [["b"], ["i"]]], [" "], ["getUser", [["b"], ["c"]]]] } };
  const markdown = renderNotionTreeToMarkdown({ id: "page", block: { type: "page", properties: { title: [["Root"]] } }, children: [
    { id: "text", block, children: [] },
  ] });
  const parsed = parseNotionMarkdown(body(markdown))[0];

  assert.match(markdown, /\*\*\*both\*\*\*/);
  assert.match(markdown, /\*\*`getUser`\*\*/);
  assert.equal(notionBlockContentHash(block), notionBlockContentHash(parsed));
});

test("notion formatted text preserves delimiter characters", () => {
  const block = { type: "text", properties: { title: [["a*b", [["b"]]]] } };
  const markdown = renderNotionTreeToMarkdown({ id: "page", block: { type: "page", properties: { title: [["Root"]] } }, children: [
    { id: "text", block, children: [] },
  ] });
  const parsed = parseNotionMarkdown(body(markdown))[0];
  assert.equal(notionBlockContentHash(block), notionBlockContentHash(parsed));
});

test("notion plain text parses as a single rich-text segment", () => {
  const block = parseNotionMarkdown("plain replacement")[0];
  assert.deepEqual(block.rich_text, [["plain replacement"]]);
});

test("notion plain text preserves literal Markdown syntax", () => {
  const block = { type: "text", properties: { title: [["**not bold**"]] } };
  const markdown = renderNotionTreeToMarkdown({ id: "page", block: { type: "page", properties: { title: [["Root"]] } }, children: [
    { id: "text", block, children: [] },
  ] });
  const parsed = parseNotionMarkdown(body(markdown))[0];
  assert.equal(notionBlockContentHash(block), notionBlockContentHash(parsed));
});

test("notion semantic spans preserve date mention and equation marks", () => {
  const block = { type: "text", properties: { title: [
    ["Today", [["d", { type: "date", start_date: "2026-06-16" }]]],
    [" page", [["p", "page-id", "space-id"]]],
    [" x^2", [["e", "x^2"]]],
    [" user", [["u", "user-id"]]],
  ] } };
  const markdown = renderNotionTreeToMarkdown({ id: "page", block: { type: "page", properties: { title: [["Root"]] } }, children: [
    { id: "text", block, children: [] },
  ] });
  const parsed = parseNotionMarkdown(body(markdown))[0];
  assert.equal(notionBlockContentHash(block), notionBlockContentHash(parsed));
});

test("notion parser preserves mention spans nested inside bold markdown", () => {
  const block = parseNotionMarkdown('**Owner** **<span data-notion-mention="u" data-notion-id="user-id">‣</span>**')[0];
  assert.deepEqual(block.rich_text, [
    ["Owner", [["b"]]],
    [" "],
    ["‣", [["b"], ["u", "user-id"]]],
  ]);
});

test("notion create operations reject orphan-indented Markdown", () => {
  assert.throws(
    () => buildNotionCreateOperations(parseNotionMarkdown("  Orphan child"), "page-id", "space", "user", 1700000000000, () => id()),
    /Indented Notion Markdown block has no parent at indent 0/,
  );
});

test("notion nested lists create and sync with spaces, tabs, and mixed indentation", () => {
  const canonical = "- Parent\n  - Child\n    - Grandchild\n  - Sibling\n- Next\n  - Last child";
  const base = remoteTree(canonical);
  for (const padding of ["  ", "    ", "\t", " \t"]) {
    const markdown = canonical.replace(/^( +)/gm, (spaces) => padding.repeat(spaces.length / 2));
    const blocks = parseNotionMarkdown(markdown);
    const { operations, topLevelIds } = buildNotionCreateOperations(blocks, "page-id", "space", "user", 0, () => id());
    const created = operations.filter((operation) => operation.command === "set" && operation.path.length === 0).map((operation) => operation.args);
    assert.deepEqual(created.map((block) => block.type), Array(6).fill("bulleted_list"));
    assert.deepEqual(created.map((block) => block.parent_id), ["page-id", created[0].id, created[1].id, created[0].id, "page-id", created[4].id]);
    assert.deepEqual(topLevelIds, [created[0].id, created[4].id]);
    assert.deepEqual(diffNotionBlockTrees(base, blocks, sidecarBlocksFromNotionTree(base), { spaceId: "space", userId: "user", currentTime: 0 }), { operations: [], summary: { inserted: 0, updated: 0, deleted: 0, moved: 0 } });
  }
});

test("notion tab indentation preserves continuation text and code tabs", () => {
  const blocks = parseNotionMarkdown("- Parent\n\tcontinuation\n\t- Child\n\t\t```go\n\t\tfunc f() {\n\t\t\treturn\n\t\t}\n\t\t```");
  assert.deepEqual(blocks.map((block) => [block.type, block.content]), [
    ["bulleted_list", "Parent\ncontinuation"],
    ["bulleted_list", "Child"],
    ["code", "func f() {\n\treturn\n}"],
  ]);
  assert.equal(parseNotionMarkdown("- Parent\n\t```go\n    func f() {\n    \treturn\n    }\n\t```")[1].content, "func f() {\n\treturn\n}");
  assert.equal(parseNotionMarkdown("- Parent\n  ```text\n\tcontent\n  ```")[1].content, "  content");
  assert.equal(parseNotionMarkdown("   ```text\n   content\n   ```")[0].content, "content");
});

test("notion creation clears parents from previous list branches", () => {
  const blocks = parseNotionMarkdown("- First\n  - Old child\n- Next\n    - New child");
  const { operations } = buildNotionCreateOperations(blocks, "page-id", "space", "user", 0, () => id());
  const created = operations.filter((operation) => operation.command === "set" && operation.path.length === 0).map((operation) => operation.args);
  assert.equal(created[3].parent_id, created[2].id);
});

test("notion diff operations preserve stable ids for local edits", () => {
  const ambient = { spaceId: "space", userId: "user", currentTime: 1700000000000 };
  const base = remoteTree("first\n\nsecond\n\nthird\n");
  assert.deepEqual(diffNotionBlockTrees(base, parseNotionMarkdown("first\n\nsecond\n\nthird\n"), sidecarBlocksFromNotionTree(base), ambient), { operations: [], summary: { inserted: 0, updated: 0, deleted: 0, moved: 0 } });
  const updated = diffNotionBlockTrees(base, parseNotionMarkdown("first\n\nedited second\n\nthird\n"), sidecarBlocksFromNotionTree(base), ambient);
  assert.equal(updated.summary.updated, 1);
  assert.equal(updated.operations.filter((operation) => operation.command === "updateBlockPropertyValue" && operation.path.join("/") === "properties/title")[0].pointer.id, base.children[1].id);
  const inserted = diffNotionBlockTrees(base, parseNotionMarkdown("first\n\nsecond\n\nnew\n\nthird\n"), sidecarBlocksFromNotionTree(base), ambient);
  assert.equal(inserted.summary.inserted, 1);
  assert.equal(inserted.operations.some((operation) => operation.command === "listAfter" && operation.args.after === base.children[1].id), true);
  const todoBase = remoteTree("- [ ] task\n");
  const checked = diffNotionBlockTrees(todoBase, parseNotionMarkdown("- [x] task\n"), sidecarBlocksFromNotionTree(todoBase), ambient);
  assert.deepEqual(checked.operations.filter((operation) => operation.path.join("/") === "properties/checked")[0].args.primitiveOp.args, [["Yes"]]);
});

test("notion diff aligns pages and equations by canonical content near insertions", () => {
  const ambient = { spaceId: "space", userId: "user", currentTime: 1700000000000 };
  const base = remoteTree(":::page\nChild page\n:::\n\n:::equation\nE=mc^2\n:::");
  const local = parseNotionMarkdown("Inserted\n\n:::page\nChild page\n:::\n\n:::equation\nE=mc^2\n:::");
  const diff = diffNotionBlockTrees(base, local, sidecarBlocksFromNotionTree(base), ambient);

  assert.deepEqual(diff.summary, { inserted: 1, updated: 0, deleted: 0, moved: 0 });
  assert.equal(diff.operations.some((operation) => [base.children[0].id, base.children[1].id].includes(operation.pointer.id) && operation.path.join("/") === "type"), false);
});

test("notion diff creates every block in inserted nested subtrees", () => {
  const ambient = { spaceId: "space", userId: "user", currentTime: 1700000000000 };
  const base = remoteTree("first\n\nthird");
  const result = diffNotionBlockTrees(base, parseNotionMarkdown("first\n\n- parent\n  - child\n\nthird"), sidecarBlocksFromNotionTree(base), ambient);
  const created = result.operations.filter((operation) => operation.command === "set" && operation.path.length === 0);
  assert.deepEqual(result.summary, { inserted: 2, updated: 0, deleted: 0, moved: 0 });
  assert.deepEqual(created.map((operation) => operation.args.type), ["bulleted_list", "bulleted_list"]);
  assert.equal(created[1].args.parent_id, created[0].args.id);
});

test("notion diff updates child blocks under unchanged parents", () => {
  const ambient = { spaceId: "space", userId: "user", currentTime: 1700000000000 };
  const base = remoteTree("- Parent\n  :::text\n  Old child\n  :::");
  const result = diffNotionBlockTrees(base, parseNotionMarkdown("- Parent\n  :::text\n  New child\n  :::"), sidecarBlocksFromNotionTree(base), ambient);
  assert.equal(result.summary.updated, 1);
  assert.equal(result.operations.some((operation) => operation.pointer.id === base.children[0].children[0].id && operation.path.join("/") === "properties/title"), true);
});

test("notion diff updates child blocks under changed parents", () => {
  const ambient = { spaceId: "space", userId: "user", currentTime: 1700000000000 };
  const base = remoteTree("- Old parent\n  :::text\n  Old child\n  :::");
  const result = diffNotionBlockTrees(base, parseNotionMarkdown("- New parent\n  :::text\n  New child\n  :::"), sidecarBlocksFromNotionTree(base), ambient);
  assert.equal(result.summary.updated, 2);
  assert.equal(result.operations.some((operation) => operation.pointer.id === base.children[0].id && operation.path.join("/") === "properties/title"), true);
  assert.equal(result.operations.some((operation) => operation.pointer.id === base.children[0].children[0].id && operation.path.join("/") === "properties/title"), true);
});

test("notion diff clears stale format when converting toggles to text", () => {
  const ambient = { spaceId: "space", userId: "user", currentTime: 1700000000000 };
  const base = remoteTree(":::toggle\nDetails\n:::");
  const result = diffNotionBlockTrees(base, parseNotionMarkdown("Details"), sidecarBlocksFromNotionTree(base), ambient);
  assert.equal(result.summary.updated, 1);
  assert.equal(result.operations.some((operation) => operation.pointer.id === base.children[0].id && operation.path.join("/") === "format" && JSON.stringify(operation.args) === "{}"), true);
});

test("notion diff replaces stale properties when changing block types", () => {
  const ambient = { spaceId: "space", userId: "user", currentTime: 1700000000000 };
  const base = remoteTree("![old](https://example.com/old.png)");
  const result = diffNotionBlockTrees(base, parseNotionMarkdown("plain replacement"), sidecarBlocksFromNotionTree(base), ambient);
  const properties = result.operations.find((operation) => operation.pointer.id === base.children[0].id && operation.path.join("/") === "properties");
  assert.equal(result.summary.updated, 1);
  assert.equal(properties.command, "updateBlockPropertyValue");
  assert.deepEqual(properties.args.primitiveOp.args, { title: [["plain replacement"]] });
});

test("notion diff reorders existing siblings without recreating blocks", () => {
  const ambient = { spaceId: "space", userId: "user", currentTime: 1700000000000 };
  const base = remoteTree("first\n\nsecond");
  const result = diffNotionBlockTrees(base, parseNotionMarkdown("second\n\nfirst"), sidecarBlocksFromNotionTree(base), ambient);
  assert.deepEqual(result.summary, { inserted: 0, updated: 0, deleted: 0, moved: 1 });
  assert.equal(result.operations.some((operation) => operation.command === "set" && operation.path.length === 0), false);
  assert.equal(result.operations.some((operation) => operation.path.join("/") === "alive"), false);
  assert.equal(result.operations.some((operation) => operation.command === "listBefore" && operation.args.id === base.children[1].id), true);
});

test("notion diff inserts several blocks ahead of a table without touching later blocks", () => {
  const ambient = { spaceId: "space", userId: "user", currentTime: 1700000000000 };
  const tail = "before\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nbetween\n\n| C | D |\n| --- | --- |\n| 3 | 4 |\n\nafter";
  const base = remoteTree(`- one\n- two\n\n${tail}`);
  const result = diffNotionBlockTrees(base, parseNotionMarkdown(`- one\n- added\n- two\n\nnew paragraph\n\n- a\n- b\n- c\n- d\n\n${tail}`), sidecarBlocksFromNotionTree(base), ambient);
  assert.deepEqual(result.summary, { inserted: 6, updated: 0, deleted: 0, moved: 0 });
  assert.deepEqual(result.operations.filter((operation) => operation.pointer.id !== base.id).map((operation) => operation.path.length), [0, 0, 0, 0, 0, 0]);
});

test("notion diff updates exactly one block for a one-paragraph edit in a long document", () => {
  const ambient = { spaceId: "space", userId: "user", currentTime: 1700000000000 };
  const paragraphs = Array.from({ length: 200 }, (_, index) => index % 10 === 0 ? `| H${index} | V |\n| --- | --- |\n| ${index} | x |` : `paragraph ${index}`);
  const base = remoteTree(paragraphs.join("\n\n"));
  const result = diffNotionBlockTrees(base, parseNotionMarkdown(paragraphs.join("\n\n").replace("paragraph 101", "paragraph one hundred and one")), sidecarBlocksFromNotionTree(base), ambient);
  assert.deepEqual(result.summary, { inserted: 0, updated: 1, deleted: 0, moved: 0 });
  assert.deepEqual(result.operations.map((operation) => operation.path.join("/")), ["properties/title", "last_edited_time"]);
});

test("notion diff deletes and creates instead of converting between tables and other blocks", () => {
  const ambient = { spaceId: "space", userId: "user", currentTime: 1700000000000 };
  const table = "| A | B |\n| --- | --- |\n| 1 | 2 |";
  for (const [before, after, summary] of [[table, "replacement", { inserted: 1, updated: 0, deleted: 3, moved: 0 }], ["replacement", table, { inserted: 3, updated: 0, deleted: 1, moved: 0 }]]) {
    const base = remoteTree(`first\n\n${before}\n\nlast`);
    const result = diffNotionBlockTrees(base, parseNotionMarkdown(`first\n\n${after}\n\nlast`), sidecarBlocksFromNotionTree(base), ambient);
    assert.deepEqual(result.summary, summary);
    assert.equal(result.operations.some((operation) => operation.path.join("/") === "type"), false);
    assert.equal(result.operations.some((operation) => operation.path.join("/") === "alive" && operation.pointer.id === base.children[1].id), true);
  }
});

test("notion diff creates new rows inside their existing table in order", () => {
  const ambient = { spaceId: "space", userId: "user", currentTime: 1700000000000 };
  const base = remoteTree("| A | B |\n| --- | --- |\n| 1 | 2 |");
  const result = diffNotionBlockTrees(base, parseNotionMarkdown("| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n| 5 | 6 |"), sidecarBlocksFromNotionTree(base), ambient);
  const created = result.operations.filter((operation) => operation.command === "set" && operation.path.length === 0);
  const placed = result.operations.filter((operation) => operation.path.join("/") === "content");
  assert.deepEqual(result.summary, { inserted: 2, updated: 0, deleted: 0, moved: 0 });
  assert.deepEqual(created.map((operation) => operation.args.parent_id), [base.children[0].id, base.children[0].id]);
  assert.deepEqual(placed.map((operation) => [operation.pointer.id, operation.command, operation.args.after]), [[base.children[0].id, "listAfter", base.children[0].children[1].id], [base.children[0].id, "listAfter", created[0].args.id]]);
});

test("notion create operations parent nested blocks and preserve metadata", () => {
  const blocks = parseNotionMarkdown(":::callout\nCareful\n  - child item\n:::\n\n![Diagram](https://example.com/diagram.png)");
  const { operations, topLevelIds } = buildNotionCreateOperations(blocks, "page-id", "space", "user", 1700000000000, () => id());
  const sets = operations.filter((operation) => operation.command === "set" && operation.path.length === 0);
  assert.equal(topLevelIds.length, 2);
  assert.deepEqual(sets.map((operation) => operation.args.type), ["callout", "bulleted_list", "image"]);
  assert.equal(sets[1].args.parent_id, topLevelIds[0]);
  assert.deepEqual(sets[2].args.properties.source, [["https://example.com/diagram.png"]]);
  assert.equal(sets[0].args.created_time, 1700000000000);
  assert.equal(sets[0].args.last_edited_by_id, "user");
});

test("notion document synchronization runs in TypeScript without process delegation", async () => {
  const page = remoteTree("Old body\n", "Old title");
  const submitted = [];
  const blockMap = {
    [page.id]: { value: { value: { ...page.block, id: page.id, content: page.children.map((child) => child.id), space_id: "space" } } },
    ...Object.fromEntries(page.children.map((child) => [child.id, { value: { value: { ...child.block, id: child.id, content: child.children.map((grandchild) => grandchild.id), space_id: "space" } } }])),
  };
  const runtime = {
    http: { request: async (input, init = {}) => {
      const path = String(input).split("/api/v3/")[1];
      if (path === undefined) return new Response("{}", { headers: { "content-type": "application/json" } });
      const body = init.body === undefined ? {} : JSON.parse(init.body);
      if (path === "getActivityLog") return Response.json({ recordMap: {}, activityIds: [] });
      if (path === "getSpaces") return Response.json({ user: { space_view: { view: { spaceId: "space" } } } });
      if (path === "getRecordValues") return Response.json({ results: body.requests.map(({ id }) => ({ value: blockMap[id].value.value })) });
      if (path === "saveTransactionsFanout") {
        submitted.push(body.transactions[0].operations);
        return Response.json({ ok: true });
      }
      throw new Error(path);
    } },
    filesystem: { exists: async () => true, readText: async () => "# New title\n\nNew body\n", writeText: async () => {}, delete: async () => {} },
    process: { execute: async () => { throw new Error("process delegation is forbidden"); } },
    clock: { now: () => new Date("2026-06-10T12:00:00.000Z"), timezone: (name) => new Intl.DateTimeFormat("en-US", { timeZone: name }) },
    openFiles: { open: async () => {} },
    configuration: { get: (name) => ({ HOME: "/home" })[name] },
    secrets: { get: async () => "" },
    cookies: { load: async () => [{ name: "notion_user_id", value: "user" }, { name: "token_v2", value: "token" }], loadSaved: async () => [{ name: "notion_user_id", value: "user" }, { name: "token_v2", value: "token" }], metadata: async () => ({}), delete: async () => {} },
    gmailTokens: { load: async () => ({}), refresh: async () => ({}) },
  };
  const result = await synchronizeNotionDocument(runtime, "https://www.notion.so/Page-34e199a9a61f8012acf4f79101bae370", notionSource, { page_id: page.id, blocks: sidecarBlocksFromNotionTree(page), markdown: "# Old title\n\nOld body" }, "# New title\n\nNew body\n", "/workspace/page.md");
  assert.equal(result.title, "New title");
  assert.equal(result.markdown, "# New title\n\nNew body");
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].some((operation) => operation.path.join("/") === "properties/title"), true);
  assert.equal(submitted[0].some((operation) => operation.path.join("/") === "properties/title" && operation.pointer.id === page.children[0].id), true);
  assert.equal(result.data.page_id, page.id);
  assert.deepEqual(result.data.blocks.map((block) => block.type), ["page", "text"]);
});

test("notion synchronization uses the fetched page workspace for transactions", async () => {
  const page = remoteTree("Old body\n", "Old title");
  const submitted = [];
  const blockMap = {
    [page.id]: { value: { value: { ...page.block, id: page.id, content: page.children.map((child) => child.id), space_id: "page-space" } } },
    ...Object.fromEntries(page.children.map((child) => [child.id, { value: { value: { ...child.block, id: child.id, content: child.children.map((grandchild) => grandchild.id), space_id: "page-space" } } }])),
  };
  const seenHeaders = [];
  const runtime = {
    http: { request: async (input, init = {}) => {
      const path = String(input).split("/api/v3/")[1];
      if (path === undefined) return new Response("{}", { headers: { "content-type": "application/json" } });
      seenHeaders.push(init.headers);
      const body = init.body === undefined ? {} : JSON.parse(init.body);
      if (path === "getActivityLog") return Response.json({ recordMap: {}, activityIds: [] });
      if (path === "getSpaces") return Response.json({ user: { space_view: { first: { spaceId: "first-space" }, page: { spaceId: "page-space" } } } });
      if (path === "getRecordValues") return Response.json({ results: body.requests.map(({ id }) => ({ value: blockMap[id].value.value })) });
      if (path === "saveTransactionsFanout") {
        submitted.push(body.transactions[0]);
        return Response.json({ ok: true });
      }
      throw new Error(path);
    } },
    clock: { now: () => new Date("2026-06-10T12:00:00.000Z"), timezone: (name) => new Intl.DateTimeFormat("en-US", { timeZone: name }) },
    cookies: { load: async () => [{ name: "notion_user_id", value: "user" }, { name: "token_v2", value: "token" }], loadSaved: async () => [{ name: "notion_user_id", value: "user" }, { name: "token_v2", value: "token" }], metadata: async () => ({}), delete: async () => {} },
  };
  await synchronizeNotionDocument(runtime, "https://www.notion.so/Page-34e199a9a61f8012acf4f79101bae370", notionSource, { markdown: "# Old title\n\nOld body" }, "# New title\n\nNew body", "/workspace/page.md");
  assert.equal(seenHeaders.find((headers) => headers["x-notion-space-id"] === "page-space")["x-notion-space-id"], "page-space");
  assert.equal(submitted[0].spaceId, "page-space");
  assert.equal(submitted[0].operations.every((operation) => operation.pointer.spaceId === "page-space"), true);
});

test("notion synchronization preserves remote title when local Markdown omits H1", async () => {
  const page = remoteTree("Old body\n", "Remote title");
  const submitted = [];
  const blockMap = {
    [page.id]: { value: { value: { ...page.block, id: page.id, content: page.children.map((child) => child.id), space_id: "space" } } },
    ...Object.fromEntries(page.children.map((child) => [child.id, { value: { value: { ...child.block, id: child.id, content: child.children.map((grandchild) => grandchild.id), space_id: "space" } } }])),
  };
  const runtime = {
    http: { request: async (input, init = {}) => {
      const path = String(input).split("/api/v3/")[1];
      if (path === undefined) return new Response("{}", { headers: { "content-type": "application/json" } });
      const bodyValue = init.body === undefined ? {} : JSON.parse(init.body);
      if (path === "getActivityLog") return Response.json({ recordMap: {}, activityIds: [] });
      if (path === "getSpaces") return Response.json({ user: { space_view: { view: { spaceId: "space" } } } });
      if (path === "getRecordValues") return Response.json({ results: bodyValue.requests.map(({ id }) => ({ value: blockMap[id].value.value })) });
      if (path === "saveTransactionsFanout") {
        submitted.push(bodyValue.transactions[0].operations);
        return Response.json({ ok: true });
      }
      throw new Error(path);
    } },
    filesystem: { exists: async () => true, readText: async () => "New body\n", writeText: async () => {}, delete: async () => {} },
    clock: { now: () => new Date("2026-06-10T12:00:00.000Z"), timezone: (name) => new Intl.DateTimeFormat("en-US", { timeZone: name }) },
    cookies: { load: async () => [{ name: "notion_user_id", value: "user" }, { name: "token_v2", value: "token" }], loadSaved: async () => [{ name: "notion_user_id", value: "user" }, { name: "token_v2", value: "token" }], metadata: async () => ({}), delete: async () => {} },
  };
  const result = await synchronizeNotionDocument(runtime, "https://www.notion.so/Page-34e199a9a61f8012acf4f79101bae370", notionSource, { page_id: page.id, blocks: sidecarBlocksFromNotionTree(page), markdown: "# Remote title\n\nOld body" }, "New body\n", "/workspace/page.md");
  assert.equal(result.title, "Remote title");
  assert.equal(result.markdown, "# Remote title\n\nNew body");
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].some((operation) => operation.pointer.id === page.id && operation.path.join("/") === "properties/title"), false);
  assert.equal(submitted[0].some((operation) => operation.pointer.id === page.children[0].id && operation.path.join("/") === "properties/title"), true);
});

test("notion synchronization merges remote title with local body edits", async () => {
  const page = remoteTree("Old body\n", "Remote title");
  const submitted = [];
  const result = await synchronizeNotionDocument(notionRuntime(page, submitted), "https://www.notion.so/Page-34e199a9a61f8012acf4f79101bae370", notionSource, { markdown: "# Old title\n\nOld body" }, "# Old title\n\nNew body", "/workspace/page.md");
  assert.equal(result.title, "Remote title");
  assert.equal(result.markdown, "# Remote title\n\nNew body");
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].some((operation) => operation.pointer.id === page.id && operation.path.join("/") === "properties/title"), false);
  assert.equal(submitted[0].some((operation) => operation.pointer.id === page.children[0].id && operation.path.join("/") === "properties/title"), true);
});

test("notion synchronization merges local title with remote body edits", async () => {
  const page = remoteTree("Remote body\n", "Old title");
  const submitted = [];
  const result = await synchronizeNotionDocument(notionRuntime(page, submitted), "https://www.notion.so/Page-34e199a9a61f8012acf4f79101bae370", notionSource, { markdown: "# Old title\n\nOld body" }, "# Local title\n\nOld body", "/workspace/page.md");
  assert.equal(result.title, "Local title");
  assert.equal(result.markdown, "# Local title\n\nRemote body");
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].some((operation) => operation.pointer.id === page.id && operation.path.join("/") === "properties/title"), true);
  assert.equal(submitted[0].some((operation) => operation.pointer.id === page.children[0].id && operation.path.join("/") === "properties/title"), false);
});

test("notion synchronization hydrates stored user mention handles", async () => {
  const page = remoteTree("- **Owner** @owner\n", "Root");
  const submitted = [];
  const result = await synchronizeNotionDocument(
    notionRuntime(page, submitted),
    "https://www.notion.so/Page-34e199a9a61f8012acf4f79101bae370",
    notionSource,
    { markdown: "# Root\n\n- **Owner** @owner", user_mentions: { "user-id": "owner" } },
    "# Root\n\n- **Owner** @owner",
    "/workspace/page.md",
  );
  assert.equal(result.markdown, "# Root\n\n- **Owner** @owner");
  assert.deepEqual(result.data.user_mentions, { "user-id": "owner" });
  assert.equal(submitted.length, 1);
  const titleUpdate = submitted[0].find((operation) => operation.path.join("/") === "properties/title" && operation.pointer.id === page.children[0].id);
  assert.deepEqual(titleUpdate.args.primitiveOp.args, [["Owner", [["b"]]], [" "], ["‣", [["u", "user-id"]]]]);
});

test("notion synchronization updates title without parsing unchanged opaque body", async () => {
  const pageId = "34e199a9-a61f-8012-acf4-f79101bae370";
  const tree = {
    id: pageId,
    block: { id: pageId, type: "page", properties: { title: [["Old"]] }, alive: true, content: ["database"] },
    children: [{ id: "database", block: { id: "database", type: "collection_view", alive: true, format: { collection_pointer: { id: "collection", spaceId: "space" } } }, children: [] }],
  };
  const submitted = [];
  const blockMap = {
    [pageId]: { value: { value: { ...tree.block, space_id: "space" } } },
    database: { value: { value: { ...tree.children[0].block, space_id: "space" } } },
  };
  const runtime = {
    http: { request: async (input, init = {}) => {
      const path = String(input).split("/api/v3/")[1];
      if (path === undefined) return new Response("{}", { headers: { "content-type": "application/json" } });
      const bodyValue = init.body === undefined ? {} : JSON.parse(init.body);
      if (path === "getActivityLog") return Response.json({ recordMap: {}, activityIds: [] });
      if (path === "getSpaces") return Response.json({ user: { space_view: { view: { spaceId: "space" } } } });
      if (path === "getRecordValues") return Response.json({ results: bodyValue.requests.map(({ id }) => ({ value: blockMap[id].value.value })) });
      if (path === "saveTransactionsFanout") {
        submitted.push(bodyValue.transactions[0].operations);
        return Response.json({ ok: true });
      }
      throw new Error(path);
    } },
    filesystem: { exists: async () => true, readText: async () => "", writeText: async () => {}, delete: async () => {} },
    process: { execute: async () => { throw new Error("process delegation is forbidden"); } },
    clock: { now: () => new Date("2026-06-10T12:00:00.000Z"), timezone: (name) => new Intl.DateTimeFormat("en-US", { timeZone: name }) },
    openFiles: { open: async () => {} },
    configuration: { get: (name) => ({ HOME: "/home" })[name] },
    secrets: { get: async () => "" },
    cookies: { load: async () => [{ name: "notion_user_id", value: "user" }, { name: "token_v2", value: "token" }], loadSaved: async () => [{ name: "notion_user_id", value: "user" }, { name: "token_v2", value: "token" }], metadata: async () => ({}), delete: async () => {} },
    gmailTokens: { load: async () => ({}), refresh: async () => ({}) },
  };
  const baseDocument = await fetchNotionDocument(runtime, "https://www.notion.so/Page-34e199a9a61f8012acf4f79101bae370", { service: "notion", identifier: pageId, type: "document" });
  const result = await synchronizeNotionDocument(runtime, "https://www.notion.so/Page-34e199a9a61f8012acf4f79101bae370", notionSource, { markdown: baseDocument.markdown }, baseDocument.markdown.replace("# Old", "# New"), "/workspace/page.md");
  assert.equal(result.title, "New");
  assert.equal(result.markdown.includes(":::notion-opaque"), true);
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0].map((operation) => operation.path.join("/")), ["properties/title", "last_edited_time"]);
  assert.equal(submitted[0][0].command, "updateBlockPropertyValue");
  assert.deepEqual(submitted[0][0].args.primitiveOp, { command: "set", args: [["New"]] });
});


test("notion fetch and sync read current records instead of stale page chunks", async () => {
  const oldPage = remoteTree("Old paragraph\n\nDeleted paragraph", "Old title");
  const currentPage = remoteTree("Latest paragraph\n\n- parent\n  - added child", "Latest title");
  const submitted = [];
  const currentRuntime = notionRuntime(currentPage, submitted);
  const staleRecords = Object.fromEntries([oldPage, ...oldPage.children].map((node) => [node.id, { value: { value: { ...node.block, id: node.id, content: node.children.map((child) => child.id), space_id: "space" } } }]));
  const requests = [];
  const runtime = { ...currentRuntime, http: { request: async (input, init) => {
    const path = String(input).split("/api/v3/")[1];
    requests.push(path);
    if (path === "loadCachedPageChunkV2") return Response.json({ recordMap: { block: staleRecords }, cursors: [] });
    return currentRuntime.http.request(input, init);
  } } };
  const url = "https://www.notion.so/Page-34e199a9a61f8012acf4f79101bae370";
  const expected = renderNotionTreeToMarkdown(currentPage);
  assert.equal((await fetchNotionDocument(runtime, url, notionSource)).markdown, expected);
  const base = renderNotionTreeToMarkdown(oldPage);
  assert.equal((await synchronizeNotionDocument(runtime, url, notionSource, { markdown: base }, base, "/workspace/page.md")).markdown, expected);
  assert.equal(requests.includes("loadCachedPageChunkV2"), false);
  assert.equal(submitted.length, 0);
});

test("notion sync refuses conflicting body edits before writing anything", async () => {
  const page = remoteTree("User's latest body", "Page");
  const submitted = [];
  const observed = [];
  await assert.rejects(synchronizeNotionDocument(notionRuntime(page, submitted), "https://www.notion.so/Page-34e199a9a61f8012acf4f79101bae370", notionSource, { markdown: "# Page\n\nOriginal body" }, "# Page\n\nLocal edit", "/workspace/page.md", doc => observed.push(doc)), WireMergeConflict);
  assert.deepEqual(observed.map(doc => doc.markdown), ["# Page\n\nUser's latest body"]);
  assert.equal(observed[0].data.blocks[1].id, page.children[0].id);
  assert.equal(submitted.length, 0);
});


test("Notion submits no operation when persisting the observed parent fails", async () => {
  const submitted = [], runtime = notionRuntime(remoteTree("Original", "Page"), submitted);
  await assert.rejects(synchronizeNotionDocument(runtime, "https://www.notion.so/" + notionSource.identifier, notionSource,
    { markdown: "# Page\n\nOriginal" }, "# Page\n\nLocal", "page.md", async () => {
      await Promise.resolve();
      throw new Error("history write failed");
    }), /history write failed/);
  assert.equal(submitted.length, 0);
});

test("Notion guarded pushes detect a same-block edit during save preparation", async () => {
  for (const requireConditionalWrite of [true, false]) {
    const page = remoteTree("Original", "Page");
    const submitted = [], runtime = notionRuntime(page, submitted);
    const request = runtime.http.request;
    let online = "Original";
    const childId = page.children[0].id;
    runtime.http.request = async (url, init) => {
      const response = await request(url, init);
      if (String(url).endsWith("/getRecordValues") && JSON.parse(init.body).requests[0].id === childId) {
        const { results } = await response.json();
        results[0].value.properties.title = [[online]];
        return Response.json({ results });
      }
      if (String(url).endsWith("/saveTransactionsFanout")) {
        const write = submitted[0].find(op => op.pointer.id === childId && op.path.join("/") === "properties/title");
        online = write.args.primitiveOp.args[0][0];
      }
      return response;
    };
    const sync = synchronizeNotionDocument(runtime, "https://www.notion.so/" + notionSource.identifier, notionSource,
      { markdown: "# Page\n\nOriginal" }, "# Page\n\nLocal", "page.md", doc => {
        if (online === "Original") assert.equal(doc.markdown, "# Page\n\nOriginal");
        else assert.equal(doc.markdown, "# Page\n\nConcurrent edit");
        online = "Concurrent edit";
      }, requireConditionalWrite);
    if (requireConditionalWrite) {
      await assert.rejects(sync, WireMergeConflict);
      assert.equal(online, "Concurrent edit");
      assert.equal(submitted.length, 0);
    } else {
      assert.equal((await sync).wroteRemote, true);
      assert.equal(online, "Local"); // Legacy save has no revision precondition.
    }
  }
});

test("Notion guarded pushes save unchanged pages, including nested insertions and titles", async () => {
  for (const [original, target] of [
    ["# Page\n\nOriginal", "# Page\n\nLocal"],
    ["# Page\n\nOriginal", "# Renamed\n\nOriginal"],
    ["# Page\n\n1. Queue?\n  - Tasks or events?", "# Page\n\n1. Queue?\n  - Tasks or events?\n    - Both are valuable."],
  ]) {
    const submitted = [];
    const page = remoteTree(body(original), "Page");
    const runtime = notionRuntime(page, submitted);
    const request = runtime.http.request;
    let pageReads = 0;
    runtime.http.request = async (url, init) => {
      if (String(url).endsWith("/getRecordValues") && JSON.parse(init.body).requests[0].id === page.id) pageReads++;
      if (String(url).endsWith("/saveTransactionsFanout")) assert.equal(pageReads, 2);
      return request(url, init);
    };
    const result = await synchronizeNotionDocument(runtime, "https://www.notion.so/" + notionSource.identifier,
      notionSource, { markdown: original }, target, "page.md", undefined, true);
    assert.equal(result.wroteRemote, true);
    assert.equal(result.markdown, target);
    assert.equal(submitted.length, 1);
  }
});

test("Notion email mentions become native users, preserve formatting, and survive a second sync", async () => {
  const page = remoteTree("Old body", "Root");
  const submitted = [];
  const runtime = notionRuntime(page, submitted);
  const request = runtime.http.request;
  let lookups = 0;
  runtime.http.request = async (url, init) => {
    if (String(url).endsWith("/getVisibleUsers")) { lookups += 1; return Response.json({ users: [{ userId: "alice", aliases: ["alice@example.com"] }] }); }
    return request(url, init);
  };
  const markdown = "# Root\n\n- **[@Alice](mailto:alice@example.com)**\n- [Email](mailto:alice@example.com)\n- `[@Alice](mailto:alice@example.com)`\n\n| Owner |\n| --- |\n| [@Alice](mailto:alice@example.com) |";
  const result = await synchronizeNotionDocument(runtime, "https://www.notion.so/Page-34e199a9a61f8012acf4f79101bae370", notionSource, { markdown: "# Root\n\nOld body" }, markdown, "/workspace/page.md");
  assert.equal(lookups, 1);
  assert.equal(result.markdown, markdown);
  assert.deepEqual(result.data.email_mentions, { alice: "[@Alice](mailto:alice@example.com)" });
  assert.match(JSON.stringify(submitted), /\["u","alice"\]/);
  assert.match(JSON.stringify(submitted), /mailto:alice@example.com/);
  const remoteMarkdown = body(markdown).replaceAll("[@Alice](mailto:alice@example.com)", '<span data-notion-mention="u" data-notion-id="alice">‣</span>');
  const remote = remoteTree(remoteMarkdown.replace('`<span data-notion-mention="u" data-notion-id="alice">‣</span>`', '`[@Alice](mailto:alice@example.com)`'), "Root");
  const secondSubmitted = [];
  const secondRuntime = notionRuntime(remote, secondSubmitted);
  const secondRequest = secondRuntime.http.request;
  secondRuntime.http.request = async (url, init) => String(url).endsWith("/getVisibleUsers") ? Response.json({ users: [{ userId: "alice", aliases: ["alice@example.com"] }] }) : secondRequest(url, init);
  const second = await synchronizeNotionDocument(secondRuntime, "https://www.notion.so/Page-34e199a9a61f8012acf4f79101bae370", notionSource, result.data, result.markdown, "/workspace/page.md");
  assert.equal(second.markdown, markdown);
  assert.equal(secondSubmitted.length, 0);
});

test("Notion rejects missing and ambiguous email mentions before writing", async () => {
  for (const users of [[], [{ userId: "one", aliases: ["alice@example.com"] }, { userId: "two", aliases: ["alice@example.com"] }]]) {
    const submitted = [];
    const runtime = notionRuntime(remoteTree("Old body", "Root"), submitted);
    const request = runtime.http.request;
    runtime.http.request = async (url, init) => String(url).endsWith("/getVisibleUsers") ? Response.json({ users }) : request(url, init);
    await assert.rejects(synchronizeNotionDocument(runtime, "https://www.notion.so/Page-34e199a9a61f8012acf4f79101bae370", notionSource, { markdown: "# Root\n\nOld body" }, "# Root\n\n[@Alice](mailto:alice@example.com)", "/workspace/page.md"), /Expected one Notion user/);
    assert.equal(submitted.length, 0);
  }
});

test("Notion user lookup matches email aliases and names", async () => {
  const runtime = notionRuntime(remoteTree("", "Root"), []);
  const request = runtime.http.request;
  runtime.http.request = async (url, init) => {
    if (String(url).endsWith("/getVisibleUsers")) return Response.json({ users: [{ userId: "alice", aliases: ["alice@example.com"] }, { userId: "bob", aliases: ["bob@example.com"] }] });
    if (String(url).endsWith("/getRecordValues")) return Response.json({ results: [{ value: { name: "Alice Smith" } }, { value: { name: "Bob Jones" } }] });
    return request(url, init);
  };
  assert.deepEqual(await lookupNotionUsers(runtime, "ALICE@example.com"), [{ userId: "alice", aliases: ["alice@example.com"] }]);
  assert.deepEqual(await lookupNotionUsers(runtime, "Alice Smith"), [{ userId: "alice", aliases: ["alice@example.com"], name: "Alice Smith" }]);
});


test("notion comments include paginated threads and replies without becoming page edits", async () => {
  const page = remoteTree("Original body", "Root");
  const submitted = [];
  const requested = [];
  const wrap = (value) => ({ value: { value } });
  const firstComment = { id: "first", version: 2, text: [["First ", [["b"]]], ["comment"]], alive: true, created_by_id: "alice", created_time: 1000 };
  const reply = { id: "reply", version: 1, text: [["Latest reply\nSecond line"]], alive: true, created_by_id: "bob", created_time: 2000 };
  const inline = { id: "inline", version: 2, parent_id: page.children[0].id, context: [["Original body"]], resolved: false, comments: ["first", "reply", "deleted"] };
  const pageThread = { id: "page-thread", version: 1, parent_id: page.id, resolved: true, comments: ["page-comment"] };
  const activityPages = [
    { activityIds: Array.from({ length: 100 }, (_, index) => `activity-${index}`), recordMap: {
      discussion: { inline: wrap(inline) },
      comment: { first: wrap(firstComment), deleted: wrap({ id: "deleted", version: 1, alive: false, text: [["Deleted comment"]] }) },
      notion_user: { alice: wrap({ id: "alice", version: 1, name: "Alice" }) },
    } },
    { activityIds: ["last"], recordMap: {
      discussion: { inline: wrap({ ...inline, version: 1, comments: ["first"] }), page: wrap(pageThread), unrelated: wrap({ id: "unrelated", version: 1, parent_id: "other-page", comments: ["secret"] }) },
      comment: { first: wrap(firstComment), "page-comment": wrap({ ...firstComment, id: "page-comment", created_by_table: "bot", created_by_id: "bot-id", text: [["Resolved page comment"]] }) },
    } },
  ];
  const values = { comment: { reply }, notion_user: { bob: { id: "bob", name: "Bob" } }, bot: { "bot-id": { id: "bot-id", name: "Review Bot" } } };
  const baseRuntime = notionRuntime(page, submitted);
  const runtime = { ...baseRuntime, http: { request: async (input, init) => {
    const path = String(input).split("/api/v3/")[1];
    if (path === "getActivityLog") {
      const payload = JSON.parse(init.body);
      assert.equal(payload.spaceId, "space");
      assert.equal(payload.navigableBlock.id, page.id);
      assert.equal(init.headers["x-notion-space-id"], "space");
      if (payload.startingAfterId !== undefined) assert.equal(payload.startingAfterId, "activity-99");
      return Response.json(activityPages[payload.startingAfterId === undefined ? 0 : 1]);
    }
    if (path === "getRecordValues") {
      const { requests } = JSON.parse(init.body);
      if (requests[0].table === "block") return baseRuntime.http.request(input, init);
      requested.push(...requests);
      return Response.json({ results: requests.map(({ table, id }) => ({ value: values[table][id] })) });
    }
    return baseRuntime.http.request(input, init);
  } } };
  const url = "https://www.notion.so/34e199a9a61f8012acf4f79101bae370";
  const fetched = await fetchNotionDocument(runtime, url, notionSource);
  assert.equal(fetched.title, "Root");
  assert.match(fetched.markdown, /## Comments \(read-only\)/);
  assert.match(fetched.markdown, /> Original body/);
  assert.match(fetched.markdown, /\*\*Alice\*\* — 1970-01-01T00:00:01.000Z/);
  assert.match(fetched.markdown, /\*\*First\*\* comment/);
  assert.match(fetched.markdown, /\*\*Bob\*\* — 1970-01-01T00:00:02.000Z/);
  assert.match(fetched.markdown, /Latest reply\nSecond line/);
  assert.match(fetched.markdown, /Page comment.*\(resolved\)/);
  assert.match(fetched.markdown, /\*\*Review Bot\*\* — 1970-01-01T00:00:01.000Z\n\nResolved page comment/);
  assert.equal(fetched.markdown.includes("Deleted comment"), false);
  assert.equal(fetched.markdown.includes("secret"), false);
  assert.equal(fetched.markdown.match(/Latest reply/g).length, 1);
  assert.deepEqual(requested, [{ table: "comment", id: "reply" }, { table: "notion_user", id: "bob" }, { table: "bot", id: "bot-id" }]);
  assert.equal(fetched.data.markdown, fetched.markdown);
  assert.deepEqual(fetched.data.blocks.map((block) => block.type), ["page", "text"]);
  const oldMarkdown = fetched.markdown.replace("Latest reply", "Older reply");
  const observed = [];
  const refreshed = await synchronizeNotionDocument(runtime, url, notionSource, { markdown: oldMarkdown }, oldMarkdown, "/workspace/page.md", doc => observed.push(doc), true);
  assert.equal(refreshed.wroteRemote, false);
  assert.equal(observed[0].data.markdown, fetched.markdown);
  assert.equal(refreshed.markdown, fetched.markdown);
  assert.deepEqual(submitted, []);
  const upgraded = await synchronizeNotionDocument(runtime, url, notionSource, { markdown: "# Root\n\nOriginal body" }, "# Root\n\nOriginal body", "/workspace/page.md");
  assert.equal(upgraded.markdown, fetched.markdown);
  assert.deepEqual(submitted, []);
  const edited = await synchronizeNotionDocument(runtime, url, notionSource, { markdown: oldMarkdown }, oldMarkdown.replace("Original body", "Edited body").replace("Older reply", "Local comment edit"), "/workspace/page.md");
  assert.match(edited.markdown, /^# Root\n\nEdited body/);
  assert.match(edited.markdown, /Latest reply/);
  assert.equal(edited.markdown.includes("Local comment edit"), false);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].some((operation) => operation.command === "set" && operation.path.length === 0), false);
  assert.equal(submitted[0].every((operation) => operation.pointer.table === "block"), true);
  assert.deepEqual(submitted[0].find((operation) => operation.path.join("/") === "properties/title").args.primitiveOp.args, [["Edited body"]]);
});

test("Notion retries the throttled record read without replaying a write", async () => {
  const runtime = notionRuntime(remoteTree("Old body", "Root"), []);
  const request = runtime.http.request;
  const reads = [];
  let writes = 0;
  runtime.http.request = async (url, init) => {
    if (String(url).endsWith("/getRecordValues")) {
      reads.push(init.body);
      if (reads.length === 1) return new Response("try again", { status: 429, headers: { "retry-after": "0" } });
    }
    if (String(url).endsWith("/saveTransactionsFanout")) {
      writes++;
      return new Response("try later", { status: 429, headers: { "retry-after": "0" } });
    }
    return request(url, init);
  };
  await assert.rejects(synchronizeNotionDocument(runtime, "https://www.notion.so/Page-34e199a9a61f8012acf4f79101bae370", notionSource, { markdown: "# Root\n\nOld body" }, "# Root\n\nNew body", "/workspace/page.md"), /saveTransactionsFanout failed: 429/);
  assert.ok(reads.length >= 2);
  assert.equal(reads[0], reads[1]);
  assert.equal(writes, 1);
});


test("HTML iframes preserve attachment identities and dimensions", () => {
  const source = "attachment:12345678-1234-4234-8234-123456789abc:chart.html";
  const markdown = `<iframe src="${source}" width="100%" height="360"></iframe>`;
  const page = remoteTree(markdown);
  assert.equal(body(renderNotionTreeToMarkdown(page)), markdown);
  assert.deepEqual(diffNotionBlockTrees(page, parseNotionMarkdown(markdown), [], { spaceId: "space", userId: "user", currentTime: 1 }).operations, []);
  const created = buildNotionCreateOperations(parseNotionMarkdown(markdown), "page", "space", "user", 1).operations[0].args;
  assert.deepEqual(created.file_ids, [source.split(":")[1]]);
  assert.deepEqual(created.format, { block_page_width: true, block_height: 360 });
  assert.equal(parseNotionMarkdown(`Paragraph\n${markdown}`)[1].type, "embed");
  assert.throws(() => parseNotionMarkdown('<iframe src="chart.html" onload="alert(1)"></iframe>'), /Unsupported iframe attribute/);
  assert.equal(parseNotionMarkdown('```html\n<iframe src="chart.html"></iframe>\n```')[0].type, "code");
});

function htmlRuntime(page, submitted, files) {
  const runtime = notionRuntime(page, submitted);
  const request = runtime.http.request;
  let uploads = 0;
  const uploadedFiles = [];
  runtime.filesystem = {
    exists: async (path) => files.has(path),
    readText: async (path) => { assert.ok(files.has(path), path); return files.get(path); },
    writeText: async (path, contents) => { files.set(path, contents); },
  };
  runtime.http.request = async (url, init) => {
    if (String(url).endsWith("/getUploadFileUrl")) {
      uploads += 1;
      const payload = JSON.parse(init.body);
      assert.equal(payload.contentType, "text/html");
      assert.equal(payload.record.table, "block");
      assert.equal(payload.record.spaceId, "space");
      const fileId = id();
      uploadedFiles.push(fileId);
      return Response.json({ type: "POST", url: `attachment:${fileId}:chart.html`, signedUploadPostUrl: "https://upload.example.com/form", postHeaders: {}, fields: { key: "uploaded.html", Policy: "policy" } });
    }
    if (String(url) === "https://upload.example.com/form") {
      assert.equal(init.method, "POST");
      assert.deepEqual(init.headers, {});
      assert.equal(init.body.get("key"), "uploaded.html");
      assert.equal(init.body.get("file").type, "text/html");
      assert.equal(await init.body.get("file").text(), files.get("/workspace/chart.html"));
      return new Response(null, { status: 204 });
    }
    const response = await request(url, init);
    if (String(url).endsWith("/getRecordValues") && uploadedFiles.length > 0) {
      const data = await response.json();
      for (const result of data.results) if (result.value.id === page.id) {
        result.value.version += uploadedFiles.length;
        result.value.file_ids = [...(result.value.file_ids ?? []), ...uploadedFiles];
      }
      return Response.json(data);
    }
    return response;
  };
  return { runtime, uploads: () => uploads };
}

test("HTML upload, unchanged sync, file-only edit, and conflict do not lose content", async () => {
  const files = new Map([["/workspace/chart.html", "<h1>First</h1>"]]);
  const writes = [];
  const first = htmlRuntime(remoteTree("", "HTML test"), writes, files);
  const markdown = '# HTML test\n\n<iframe src="file:///workspace/chart.html" width="100%" height="360"></iframe>\n\n```html\n<iframe src="file:///workspace/chart.html" width="100%" height="360"></iframe>\n```';
  const uploaded = await notionService.upload(first.runtime, markdown, "/workspace/note.md");
  assert.equal(first.uploads(), 1);
  assert.equal(uploaded.markdown, markdown);
  assert.equal(writes[0][0].args.type, "page");
  assert.ok(writes[1].every((operation) => operation.args?.type !== "page"), "must not recreate the page after upload adds file_ids");
  const page = remoteTree(body(uploaded.data.remote_markdown), "HTML test");
  const secondWrites = [];
  const second = htmlRuntime(page, secondWrites, files);
  const unchanged = await synchronizeNotionDocument(second.runtime, uploaded.url, notionSource, uploaded.data, uploaded.markdown, "/workspace/note.md");
  assert.equal(unchanged.markdown, markdown);
  assert.equal(second.uploads(), 0);
  assert.equal(secondWrites.length, 0);
  files.set("/workspace/chart.html", "<h1>Second</h1>");
  const observations = [];
  const changed = await synchronizeNotionDocument(second.runtime, uploaded.url, notionSource, unchanged.data, unchanged.markdown, "/workspace/note.md", (remote) => { observations.push(remote); }, true);
  assert.equal(observations[0].markdown, markdown);
  assert.equal(changed.wroteRemote, true);
  assert.equal(second.uploads(), 1);
  assert.equal(changed.markdown, markdown);
  assert.notEqual(changed.data.html_assets[0].hash, unchanged.data.html_assets[0].hash);
  const conflict = htmlRuntime(remoteTree("Remote edit", "HTML test"), [], files);
  await assert.rejects(synchronizeNotionDocument(conflict.runtime, uploaded.url, notionSource, unchanged.data, unchanged.markdown, "/workspace/note.md"), /Markdown and Notion changed/);
  assert.equal(conflict.uploads(), 0);
});

test("HTML attachments download beside Markdown and reject overwriting local edits", async () => {
  const source = "attachment:12345678-1234-4234-8234-123456789abc:chart.html";
  const page = remoteTree(`<iframe src="${source}" height="360"></iframe>`, "HTML test");
  const files = new Map();
  const { runtime } = htmlRuntime(page, [], files);
  const request = runtime.http.request;
  runtime.http.request = async (url, init) => {
    if (String(url).endsWith("/getSignedFileUrls")) {
      assert.equal(JSON.parse(init.body).urls[0].url, source);
      return Response.json({ signedUrls: ["https://file.notion.so/chart.html"] });
    }
    if (String(url) === "https://file.notion.so/chart.html") {
      assert.match(init.headers.cookie, /token_v2=token/);
      return new Response("<h1>Downloaded</h1>", { headers: { "content-type": "text/html" } });
    }
    return request(url, init);
  };
  const fetched = await fetchNotionDocument(runtime, "https://www.notion.so/test", notionSource);
  assert.equal(files.size, 0, "preview must not create files");
  const local = await notionService.materialize(runtime, fetched, "/workspace/note.md");
  assert.match(local.markdown, /file:\/\/\/workspace\/note.assets\/12345678/);
  assert.equal(files.get(local.data.html_assets[0].path), "<h1>Downloaded</h1>");
  files.set(local.data.html_assets[0].path, "Local edit");
  await assert.rejects(notionService.materialize(runtime, fetched, "/workspace/note.md"), /Local HTML edits exist/);
});

test("Notion search preserves native ranking, sends filters, and resolves authors without writes", async () => {
  const runtime = notionRuntime(remoteTree("", "Root"), []);
  const request = runtime.http.request;
  const calls = [];
  const creator = "11111111-1111-4111-8111-111111111111";
  const editor = "22222222-2222-4222-8222-222222222222";
  const results = ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"];
  runtime.http.request = async (url, init) => {
    const path = String(url).split("/").at(-1), body = JSON.parse(init.body);
    calls.push({ path, body });
    if (path === "getVisibleUsers") return Response.json({ users: [{ userId: creator, aliases: ["author@example.com"] }, { userId: editor, aliases: ["editor@example.com"] }] });
    if (path === "getRecordValues") return Response.json({ results: body.requests.map(({ id }) => ({ value: { name: id === creator ? "Alex Author" : "Erin Editor" } })) });
    if (path !== "search") return request(url, init);
    assert.equal(init.headers["x-notion-active-user-header"], "user");
    assert.equal(init.headers["x-notion-space-id"], "space");
    assert.equal(body.query, "wrokspace");
    assert.equal(body.limit, 2);
    assert.deepEqual(body.sort, { field: "created", direction: "asc" });
    assert.deepEqual(body.filters.createdBy, [creator]);
    assert.deepEqual(body.filters.editedBy, [editor]);
    assert.deepEqual(body.filters.ancestors, ["parent"]);
    assert.deepEqual(body.filters.inTeams, ["team"]);
    assert.deepEqual(body.filters.lastEditedTime, { starting: { type: "date", start_date: "2026-01-01" } });
    assert.equal(body.filters.contentStatusFilter, "all_with_archived");
    assert.equal(body.filters.navigableBlockContentOnly, true);
    assert.deepEqual(body.excludedBlockIds, []);
    return Response.json({ total: 100, results: results.map((id, index) => ({ id, ...(index === 0 ? { highlight: { text: "A <gzkNfoUU>workspace</gzkNfoUU> study" } } : {}) })),
      recordMap: { block: Object.fromEntries(results.map((id, index) => [id, { value: { value: {
        id, properties: { title: [[index === 0 ? "Workspace [findings]" : "Other study"]] }, created_by_id: creator,
        last_edited_by_id: editor, created_time: 1000, last_edited_time: 2000,
      } } }])) } });
  };
  const output = await searchNotion(runtime, "wrokspace", { filters: {
    createdBy: ["Alex Author"], editedBy: ["editor@example.com"], ancestors: ["parent"], inTeams: ["team"],
    navigableBlockContentOnly: true, contentStatusFilter: "all_with_archived", lastEditedTime: { starting: { type: "date", start_date: "2026-01-01" } },
  }, sort: { field: "created", direction: "asc" }, limit: 2 });
  assert.equal(output[0].total, 100);
  assert.deepEqual(output[0].results.map(page => page.id), results);
  assert.equal(output[0].results[0].url, "https://www.notion.so/" + results[0].replaceAll("-", ""));
  assert.equal(output[0].results[0].excerpt, "A workspace study");
  assert.equal(output[0].results[1].excerpt, "");
  assert.equal(output[0].results[0].created_by, "Alex Author");
  assert.equal(output[0].results[0].last_edited_by, "Erin Editor");
  assert.ok(calls.every(({ path }) => ["getSpaces", "getVisibleUsers", "getRecordValues", "search"].includes(path)));
});

test("Notion search rejects missing or ambiguous authors before querying pages", async () => {
  for (const users of [[], [{ userId: "one", aliases: ["same@example.com"] }, { userId: "two", aliases: ["same@example.com"] }]]) {
    const runtime = notionRuntime(remoteTree("", "Root"), []), request = runtime.http.request;
    runtime.http.request = async (url, init) => String(url).endsWith("/getVisibleUsers") ? Response.json({ users }) : request(url, init);
    await assert.rejects(searchNotion(runtime, "", { filters: { createdBy: ["same@example.com"] }, sort: { field: "relevance" }, limit: 20 }), /Expected one Notion user/);
  }
});

test("Notion search scopes workspaces, accepts author IDs, and returns empty results", async () => {
  const runtime = notionRuntime(remoteTree("", "Root"), []), searched = [];
  const author = "11111111111141118111111111111111";
  runtime.http.request = async (url, init) => {
    const path = String(url).split("/").at(-1), body = JSON.parse(init.body);
    if (path === "getSpaces") return Response.json({ user: { space_view: { a: { spaceId: "one" }, b: { spaceId: "two" } } } });
    assert.equal(path, "search");
    assert.equal(body.query, "");
    assert.deepEqual(body.filters.createdBy, ["11111111-1111-4111-8111-111111111111"]);
    searched.push(body.spaceId);
    return Response.json({ total: 0, results: [] });
  };
  const options = { filters: { createdBy: [author] }, sort: { field: "relevance" }, limit: 20 };
  assert.deepEqual(await searchNotion(runtime, "", { ...options, spaceId: "two" }), [{ spaceId: "two", total: 0, results: [] }]);
  assert.deepEqual(searched, ["two"]);
  await searchNotion(runtime, "", options);
  assert.deepEqual(searched, ["two", "one", "two"]);
  await assert.rejects(searchNotion(runtime, "", { ...options, spaceId: "missing" }), /workspace is not available/);
  runtime.cookies.loadSaved = async () => null;
  await assert.rejects(searchNotion(runtime, "", options), /wire notion login/);
});


test("Notion directory downloads materialize HTML inside child pages", async () => {
  const root = notionSource.identifier.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5");
  const source = "attachment:12345678-1234-4234-8234-123456789abc:chart.html";
  const records = {
    [root]: { id: root, type: "page", space_id: "space", properties: { title: [["Root"]] }, content: ["child"] },
    child: { id: "child", type: "page", space_id: "space", properties: { title: [["Child"]] }, content: ["embed"] },
    embed: { id: "embed", type: "embed", space_id: "space", properties: { source: [[source]] }, format: { block_height: 360 } },
  };
  const files = new Map(), documents = new Map();
  const { runtime } = htmlRuntime(remoteTree("", "Root"), [], files);
  runtime.http.request = async (url, init) => {
    if (String(url).endsWith("/syncRecordValues")) {
      const { requests } = JSON.parse(init.body);
      return Response.json({ recordMap: { block: Object.fromEntries(requests.map(({ pointer }) => [pointer.id, { value: { value: records[pointer.id] } }])) } });
    }
    if (String(url).endsWith("/getSignedFileUrls")) return Response.json({ signedUrls: ["https://file.notion.so/chart.html"] });
    assert.equal(String(url), "https://file.notion.so/chart.html");
    return new Response("<h1>Child chart</h1>");
  };
  const result = await notionService.download(runtime, "https://www.notion.so/test", notionSource, async (path, contents) => { documents.set(path, contents); }, undefined, "/workspace/archive");
  assert.match(result.markdown, /Child/);
  assert.equal(documents.size, 1);
  assert.match([...documents.values()][0], /file:\/\/\/workspace\/archive\/root-.*\/child-child\/index.assets\//);
  assert.deepEqual([...files.values()], ["<h1>Child chart</h1>"]);
});

function attachmentRuntime(types = ["file"]) {
  const page = remoteTree("Body", "Attachments");
  for (const [index, type] of types.entries()) page.children.push({
    id: id(), children: [], block: { type, alive: true, file_ids: [`file-${index}`],
      properties: { title: [["example [file].pdf"]], source: [[`attachment:00000000-0000-4000-8000-${String(index).padStart(12, "0")}:example.pdf`]], size: [["12"]] },
      format: { block_width: 600 },
    },
  });
  const submitted = [], files = new Map(), signed = [], downloads = [];
  const runtime = notionRuntime(page, submitted), request = runtime.http.request;
  const bytes = Uint8Array.from([37, 80, 68, 70, 45, 49, 46, 55, 0, 128, 255, 10]);
  runtime.filesystem = { ...runtime.filesystem, exists: async path => files.has(path),
    readBytes: async path => files.get(path), writeBytes: async (path, contents) => files.set(path, contents),
  };
  runtime.http.request = async (url, init) => {
    if (String(url).endsWith("/getSignedFileUrls")) {
      signed.push(JSON.parse(init.body));
      return Response.json({ signedUrls: ["https://file.notion.so/example.pdf"] });
    }
    if (String(url) === "https://file.notion.so/example.pdf") {
      downloads.push(init);
      return new Response(bytes);
    }
    return request(url, init);
  };
  return { page, runtime, submitted, files, bytes, signed, downloads };
}

test("PDF file-block previews resolve fresh attachments and extract text without saving or changing sync data", async () => {
  const pdf = PdfDocument.create();
  pdf.addPage().drawText("Attachment body, not just its title", { x: 30, y: 700, size: 12 });
  const bytes = pdf.save();
  for (const type of ["file", "pdf"]) {
    for (const url of [
      `https://www.notion.so/${notionSource.identifier}`,
      `https://www.notion.so/signed/attachment%3A12345678-1234-4234-8234-123456789abc%3Areport.pdf?table=block&id=${notionSource.identifier}`,
      `https://file.notion.so/f/f/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb/report.pdf?table=block&id=${notionSource.identifier}&signature=expired`,
    ]) {
      const page = remoteTree("", "Report.pdf");
      page.block.type = type;
      page.block.properties.source = [["attachment:12345678-1234-4234-8234-123456789abc:report.pdf"]];
      const submitted = [], signed = [];
      const runtime = notionRuntime(page, submitted), request = runtime.http.request;
      runtime.http.request = async (input, init) => {
        if (String(input).endsWith("/getSignedFileUrls")) {
          signed.push(JSON.parse(init.body));
          return Response.json({ signedUrls: ["https://file.notion.so/fresh.pdf"] });
        }
        if (String(input) === "https://file.notion.so/fresh.pdf") {
          assert.match(init.headers.cookie, /token_v2=token/);
          assert.equal(init.redirect, "error");
          return new Response(bytes);
        }
        assert.equal(new URL(input).hostname, "www.notion.so");
        assert.equal(new URL(input).pathname.startsWith("/signed/"), false);
        return request(input, init);
      };
      const source = notionService.parse(new URL(url));
      const before = await fetchNotionDocument(runtime, url, source);
      const preview = await previewNotionDocument(runtime, url, source, pdfMarkdown);
      assert.match(preview.markdown, /Attachment body, not just its title/);
      assert.equal(preview.data.markdown, preview.markdown);
      assert.deepEqual(preview.data.blocks, before.data.blocks);
      assert.deepEqual(await fetchNotionDocument(runtime, url, source), before);
      assert.deepEqual(signed, [{ urls: [{ url: page.block.properties.source[0][0], permissionRecord: { table: "block", id: page.id, spaceId: "space" } }] }]);
      assert.deepEqual(submitted, []);
    }
  }
});

test("PDF preview propagates download errors and does not forward cookies to storage hosts", async () => {
  const page = remoteTree("", "Report.pdf");
  page.block.type = "file";
  page.block.properties.source = [["attachment:12345678-1234-4234-8234-123456789abc:report.pdf"]];
  const runtime = notionRuntime(page, []), request = runtime.http.request;
  runtime.http.request = async (url, init) => {
    if (String(url).endsWith("/getSignedFileUrls")) return Response.json({ signedUrls: ["https://storage.example.com/report.pdf"] });
    if (String(url).startsWith("https://storage.example.com/")) {
      assert.equal(new Headers(init.headers).has("cookie"), false);
      return new Response("Denied", { status: 403 });
    }
    return request(url, init);
  };
  await assert.rejects(previewNotionDocument(runtime, "https://www.notion.so/test", notionSource, () => assert.fail("Parser must not receive an error page")), /Notion attachment download failed: 403/);
});

test("ordinary pages and non-PDF file blocks keep their existing preview", async () => {
  const page = remoteTree("Body", "Page");
  for (const type of ["page", "file"]) {
    page.block.type = type;
    if (type === "file") page.block.properties.source = [["attachment:12345678-1234-4234-8234-123456789abc:report.txt"]];
    const runtime = notionRuntime(page, []);
    const document = await fetchNotionDocument(runtime, "https://www.notion.so/test", notionSource);
    assert.deepEqual(await previewNotionDocument(runtime, "https://www.notion.so/test", notionSource, () => assert.fail("Not a PDF")), document);
  }
});

test("Notion attachments preview as links and download exact bytes without changing block metadata", async () => {
  const { runtime, files, bytes, signed, downloads } = attachmentRuntime(["file", "pdf", "audio", "video", "image"]);
  const fetched = await fetchNotionDocument(runtime, "https://www.notion.so/test", notionSource);
  assert.equal(files.size, 0);
  assert.equal(signed.length, 0);
  assert.equal(fetched.data.attachments.length, 5);
  assert.match(fetched.markdown, /\[example \\\[file\\\]\.pdf\]\(attachment:/);
  const before = parseNotionMarkdown(body(fetched.markdown));
  const local = await notionService.materialize(runtime, fetched, "/workspace/page.md");
  assert.equal(files.size, 5, "same names from different sources must not overwrite each other");
  for (const contents of files.values()) assert.deepEqual(contents, bytes);
  assert.equal(downloads.every(init => init.headers.cookie.includes("token_v2=token") && init.redirect === "error"), true);
  assert.equal(signed.every(body => body.urls[0].permissionRecord.table === "block" && body.urls[0].permissionRecord.spaceId === "space"), true);
  assert.equal(local.data.attachment_assets.every(asset => local.markdown.includes(pathToFileURL(asset.path).href)), true);
  const after = parseNotionMarkdown(body(local.markdown));
  assert.deepEqual(after.filter(block => block.type !== "image"), before.filter(block => block.type !== "image"));
  assert.equal(local.data.remote_markdown, fetched.markdown);
  await notionService.materialize(runtime, fetched, "/workspace/page.md", local.data);
  assert.equal(downloads.length, 5, "tracked files should be reused");
  files.delete(local.data.attachment_assets[0].path);
  await notionService.materialize(runtime, fetched, "/workspace/page.md", local.data);
  assert.equal(downloads.length, 6, "missing files should be downloaded again");
  files.set(local.data.attachment_assets[0].path, new Uint8Array([1, 2, 3]));
  await assert.rejects(notionService.materialize(runtime, fetched, "/workspace/page.md"), /Local attachment edits exist/);
  assert.deepEqual(files.get(local.data.attachment_assets[0].path), new Uint8Array([1, 2, 3]));
});

test("Notion attachment sync preserves remote files and ignores link examples inside code", async () => {
  const { runtime, submitted, downloads } = attachmentRuntime();
  const url = "https://www.notion.so/test";
  const fetched = await fetchNotionDocument(runtime, url, notionSource);
  const local = await notionService.materialize(runtime, fetched, "/workspace/page.md");
  const unchanged = await synchronizeNotionDocument(runtime, url, notionSource, local.data, local.markdown, "/workspace/page.md");
  assert.equal(unchanged.wroteRemote, false);
  assert.equal(submitted.length, 0);
  const edited = await synchronizeNotionDocument(runtime, url, notionSource, local.data, local.markdown.replace("Body", "Edited body"), "/workspace/page.md");
  assert.equal(edited.wroteRemote, true);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].some(op => ["source", "file_ids"].some(key => op.path.includes(key))), false);
  assert.match(edited.markdown, /file:\/\/\/workspace\/page.assets\//);
  assert.equal(downloads.length, 1);
  const link = fetched.markdown.split("\n").find(line => line.startsWith("[example"));
  const code = { ...fetched, markdown: `${fetched.markdown}\n\n\x60\x60\x60\n${link}\n\x60\x60\x60` };
  const withCode = await notionService.materialize(runtime, code, "/workspace/page.md", local.data);
  assert.ok(withCode.markdown.endsWith(`\x60\x60\x60\n${link}\n\x60\x60\x60`));
});

test("Notion attachment downloads keep cookies off signed storage URLs and fail without writing on HTTP errors", async () => {
  for (const status of [200, 403]) {
    const { runtime, files, bytes } = attachmentRuntime();
    const request = runtime.http.request;
    runtime.http.request = async (url, init) => {
      if (String(url).endsWith("/getSignedFileUrls")) return Response.json({ signedUrls: ["https://storage.example.com/example.pdf?signature=test"] });
      if (String(url).startsWith("https://storage.example.com/")) {
        assert.equal(new Headers(init.headers).has("cookie"), false);
        return new Response(status === 200 ? bytes : "Denied", { status });
      }
      return request(url, init);
    };
    const fetched = await fetchNotionDocument(runtime, "https://www.notion.so/test", notionSource);
    const promise = notionService.materialize(runtime, fetched, "/workspace/page.md");
    if (status === 200) { await promise; assert.equal(files.size, 1); }
    else { await assert.rejects(promise, /Notion attachment download failed: 403/); assert.equal(files.size, 0); }
  }
});

test("Notion nested page exports download binary attachments alongside each page", async () => {
  const { runtime, files, bytes } = attachmentRuntime();
  const request = runtime.http.request;
  const root = "34e199a9-a61f-8012-acf4-f79101bae370";
  const records = {
    [root]: { id: root, type: "page", properties: { title: [["Root"]] }, content: ["child"], space_id: "space" },
    child: { id: "child", type: "page", properties: { title: [["Child"]] }, content: ["file"], space_id: "space" },
    file: { id: "file", type: "file", properties: { title: [["../../" + "example".repeat(30) + ".pdf"]], source: [["attachment:00000000-0000-4000-8000-000000000000:example.pdf"]] }, space_id: "space" },
  };
  runtime.http.request = async (url, init) => {
    if (!String(url).endsWith("/syncRecordValues")) return request(url, init);
    const { requests } = JSON.parse(init.body);
    return Response.json({ recordMap: { block: Object.fromEntries(requests.map(({ pointer }) => [pointer.id, { value: { value: records[pointer.id] } }])) } });
  };
  const documents = new Map();
  await notionService.download(runtime, "https://www.notion.so/test", notionSource, async (path, contents) => documents.set(path, contents), undefined, "/workspace/archive");
  assert.equal(documents.size, 1);
  assert.equal(files.size, 1);
  const [path, contents] = [...files][0];
  assert.match(path, /^\/workspace\/archive\/root-[^/]+\/child-child\/index.assets\/[^/]+$/);
  assert.deepEqual(contents, bytes);
  assert.ok(path.endsWith(".pdf"));
  assert.ok([...documents.values()][0].includes(pathToFileURL(path).href));
});

test("Notion sync upgrades existing opaque attachments while preserving adjacent local edits", async () => {
  const { runtime, submitted } = attachmentRuntime();
  const url = "https://www.notion.so/test";
  const fetched = await fetchNotionDocument(runtime, url, notionSource);
  const oldMarkdown = fetched.markdown.split("\n").filter(line => !line.startsWith("[example")).join("\n");
  const result = await synchronizeNotionDocument(runtime, url, notionSource, { ...fetched.data, markdown: oldMarkdown }, oldMarkdown.replace("Body", "Local edit"), "/workspace/page.md");
  assert.match(result.markdown, /Local edit/);
  assert.match(result.markdown, /file:\/\/\/workspace\/page.assets\//);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].filter(op => op.path[0] === "properties").length, 1);
  assert.deepEqual(submitted[0].find(op => op.path[0] === "properties").args.primitiveOp.args, [["Local edit"]]);
});
