import assert from "node:assert/strict";
import test from "node:test";
import { moveNotionPage } from "../dist/index.js";

const source = "00000000-0000-4000-8000-000000000001";
const destination = "00000000-0000-4000-8000-000000000002";
const previous = "00000000-0000-4000-8000-000000000003";
const child = "00000000-0000-4000-8000-000000000004";
function fixture({ root = false, ignoreWrites = false } = {}) {
  const page = (id, parent, content = []) => ({ id, type: "page", alive: true, space_id: "space", parent_table: parent === "space" ? "space" : "block", parent_id: parent, content, permissions: [{ type: "space_permission", role: "reader" }] });
  const records = {
    [source]: page(source, root ? "space" : previous, [child]),
    [destination]: page(destination, "space", ["existing"]),
    [previous]: page(previous, "space", ["before", source, "after"]),
    [child]: page(child, source),
  };
  const writes = [];
  const runtime = {
    cookies: { loadSaved: async () => [{ name: "token_v2", value: "token" }, { name: "notion_user_id", value: "user" }] },
    clock: { now: () => new Date("2026-12-15T00:00:00Z") },
    http: { request: async (url, init) => {
      const path = url.split("/api/v3/")[1];
      if (!path) return Response.json({});
      const body = JSON.parse(init.body);
      if (path === "getSpaces") return Response.json({ user: { space_view: { view: { spaceId: "space" } } } });
      if (path === "getRecordValues") return Response.json({ results: body.requests.map(({ id }) => ({ value: records[id] })) });
      assert.equal(path, "saveTransactionsFanout");
      writes.push(body);
      if (!ignoreWrites) for (const op of body.transactions[0].operations) {
        const record = records[op.pointer.id];
        if (op.command === "update") Object.assign(record, op.args);
        else if (op.command === "listRemove") record.content = record.content.filter(id => id !== op.args.id);
        else if (op.command === "listAfter") record.content = [...record.content.filter(id => id !== op.args.id), op.args.id];
        else assert.fail(`Unexpected operation ${op.command}`);
      }
      return Response.json({});
    } },
  };
  return { runtime, records, writes };
}

for (const root of [false, true]) test(`moves a ${root ? "workspace root" : "nested"} page without copying its contents`, async () => {
  const { runtime, records, writes } = fixture({ root });
  const contents = structuredClone(records[source].content);
  const permissions = structuredClone(records[source].permissions);
  const childBefore = structuredClone(records[child]);
  const result = await moveNotionPage(runtime, source.replaceAll("-", ""), destination);
  assert.equal(result.url, `https://www.notion.so/${source}`);
  assert.equal(result.parent_url, `https://www.notion.so/${destination}`);
  assert.equal(records[source].parent_table, "block");
  assert.equal(records[source].parent_id, destination);
  assert.deepEqual(records[source].content, contents);
  assert.deepEqual(records[source].permissions, permissions);
  assert.deepEqual(records[child], childBefore);
  assert.deepEqual(records[destination].content, ["existing", source]);
  if (!root) assert.deepEqual(records[previous].content, ["before", "after"]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].transactions.length, 1);
  await moveNotionPage(runtime, source, destination);
  assert.equal(writes.length, 1, "repeating a completed move does not write or reorder");
});

test("refuses cycles, including a destination nested in a database", async () => {
  for (const target of [source, child, destination]) {
    const { runtime, records, writes } = fixture();
    records[destination].parent_id = "database";
    records[destination].parent_table = "collection";
    records.database = { parent_id: child, parent_table: "block" };
    await assert.rejects(moveNotionPage(runtime, source, target), /itself or its descendants/);
    assert.equal(writes.length, 0);
  }
});

test("rejects unavailable, archived, cross-workspace and database pages before writing", async () => {
  for (const change of [
    records => delete records[source],
    records => delete records[destination],
    records => { records[destination].alive = false; },
    records => { records[source].type = "text"; },
    records => { records[destination].space_id = "other"; },
    records => { records[source].parent_table = "collection"; },
    records => { records[source].parent_table = "team"; },
    records => { records[destination].parent_id = "unreadable"; records[destination].parent_table = "block"; },
    records => delete records[previous],
  ]) {
    const { runtime, records, writes } = fixture();
    change(records);
    await assert.rejects(moveNotionPage(runtime, source, destination), /Cannot read|active Notion pages|across workspaces|workspace root/);
    assert.equal(writes.length, 0);
  }
});

test("does not report success when Notion has not applied the move", async () => {
  const { runtime, writes } = fixture({ ignoreWrites: true });
  await assert.rejects(moveNotionPage(runtime, source, destination), /did not confirm/);
  assert.equal(writes.length, 1);
});

test("validates page IDs before requesting Notion", async () => {
  await assert.rejects(moveNotionPage({}, "invalid", destination), /Invalid Notion page ID/);
  await assert.rejects(moveNotionPage({}, source, "invalid"), /Invalid Notion page ID/);
});

test("moves a page into a teamspace hierarchy", async () => {
  const { runtime, records } = fixture({ root: true });
  records[destination].parent_table = "team";
  records[destination].parent_id = "team";
  records.team = { parent_id: "space", parent_table: "space" };
  await moveNotionPage(runtime, source, destination);
  assert.equal(records[source].parent_id, destination);
});
