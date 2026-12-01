import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { composeAuth, createCookiesCapability } from "../dist/index.js";
import { claudeSession, scrapeClaude } from "../dist/adapters/claude.js";

test("archives all chat workspaces and pages, refreshes without overwriting local edits", async t => {
  const parent = resolve(import.meta.dirname, "../../../out");
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, "claude-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const orgs = [randomUUID(), randomUUID()];
  const chats = Array.from({length: 4}, () => ({
    uuid: randomUUID(), name: "Same / title", created_at: "2026-01-01", updated_at: "v1",
    chat_messages: [{sender: "human", content: [{type: "text", text: "My **question**"}], attachments: [], files: []}],
  }));
  let downloads = 0;
  const calls = [];
  const cookies = [{name: "sessionKey", value: "saved-session", domain: ".claude.ai", path: "/", secure: true, httpOnly: true, expires: 0}];
  const process = { execute: async (command, args) => {
    calls.push([command, ...args]);
    assert.equal(command, "playwright-cli");
    assert.ok(!args.some(arg => arg.includes("saved-session")));
    if (args.includes("state-load")) {
      const state = JSON.parse(await readFile(args.at(-1), "utf8"));
      assert.equal(state.cookies[0].value, "saved-session");
      assert.equal(state.cookies[0].expires, -1);
      assert.equal((await stat(args.at(-1))).mode & 0o777, 0o600);
    }
    if (!args.includes("eval")) return {stdout: ""};
    const fetch = async path => {
      const url = new URL(path, "https://claude.ai");
      const org = path.split("/")[3];
      let data;
      if (path === "/api/organizations") data = [...orgs.map(uuid => ({uuid, capabilities: ["chat"]})), {uuid: randomUUID(), capabilities: ["api"]}];
      else if (url.pathname.endsWith("_v2")) {
        assert.ok(orgs.includes(org));
        const archived = url.searchParams.get("archived") === "true";
        const first = org === orgs[0], offset = Number(url.searchParams.get("offset"));
        data = {data: archived ? first ? [chats[2]] : [] : [chats[first ? offset : 3]], has_more: first && !archived && !offset};
      } else {
        downloads++;
        data = chats.find(chat => path.includes(chat.uuid));
        assert.ok(data);
      }
      return {ok: true, json: () => data};
    };
    const output = await runInNewContext("(" + args.at(-2) + ")()", {fetch, location: {origin: "https://claude.ai"}});
    await writeFile(args.at(-1).slice("--filename=".length), JSON.stringify(output));
    return {stdout: ""};
  }};
  const runtime = {process, cookies: {loadSaved: async service => {assert.equal(service, "claude"); return cookies;}}};
  assert.match(await scrapeClaude(runtime, dir), /4 saved/);
  const root = join(dir, "claude");
  const notes = (await readdir(root)).filter(name => name.endsWith(".md"));
  assert.equal(notes.length, 4);
  const local = join(root, notes.find(name => name.includes(chats[0].uuid)));
  assert.match(await readFile(local, "utf8"), /## You\n\nMy \*\*question\*\*/);
  assert.deepEqual(JSON.parse(await readFile(join(root, ".originals", chats[0].uuid + ".json"))), chats[0]);
  assert.match(await scrapeClaude(runtime, dir), /4 unchanged/);
  assert.equal(downloads, 4);
  assert.ok(calls.some(call => call.includes("open")));
  assert.ok(calls.some(call => call.includes("close")));
  assert.ok(!calls.some(call => call.includes("attach")));
  assert.ok((await readdir(join(root, ".originals"))).every(name => name.endsWith(".json")));
  await writeFile(local, "My annotations");
  chats[0].updated_at = chats[1].updated_at = "v2";
  chats[1].name = "Renamed";
  assert.match(await scrapeClaude(runtime, dir), /1 saved, 2 unchanged, 1 locally edited/);
  assert.equal(await readFile(local, "utf8"), "My annotations");
  assert.equal((await readdir(root)).filter(name => name.endsWith(".md")).length, 4);
});

test("missing saved Claude login never opens a browser or changes the archive", async () => {
  await assert.rejects(() => scrapeClaude({cookies: {loadSaved: async () => null}, process: {execute: () => assert.fail("no browser")}}, "/unused"), /wire claude login/);
});

test("Claude session closes its browser and removes credentials after a failed request", async t => {
  const parent = resolve(import.meta.dirname, "../../../out");
  await mkdir(parent, {recursive: true});
  const dir = await mkdtemp(join(parent, "claude-failure-"));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const calls = [];
  const process = {execute: async (command, args) => {calls.push([command, ...args]); return {stdout: "secret must not appear in error"};}};
  await assert.rejects(() => claudeSession(process, [], dir, get => get(["/api/organizations"])), error => {
    assert.match(error.message, /wire claude login/);
    assert.ok(!error.message.includes("secret"));
    return true;
  });
  assert.ok(calls.some(call => call.includes("close")));
  assert.deepEqual(await readdir(dir), []);
});

test("Claude login waits for /new, verifies and saves the separate session", async t => {
  const parent = resolve(import.meta.dirname, "../../../out");
  await mkdir(parent, {recursive: true});
  const home = await mkdtemp(join(parent, "claude-login-"));
  t.after(() => rm(home, {recursive: true, force: true}));
  const cookies = [{name: "sessionKey", value: "personal-session", domain: ".claude.ai", path: "/", secure: true, httpOnly: true, expires: 0}];
  const organizations = [{uuid: randomUUID(), name: "Personal", capabilities: ["chat"]}];
  let saved;
  const runtime = {process: {execute: async (_, args) => {
    if (args.includes("eval")) await writeFile(args.at(-1).slice("--filename=".length), JSON.stringify([organizations]));
    return {stdout: ""};
  }}, cookies: {save: async (service, values) => {saved = {service, values};}}};
  const auth = composeAuth(runtime, {HOME: home}, async (_, extraction) => {
    assert.equal(extraction.service, "claude");
    assert.equal(extraction.freshSession, undefined);
    assert.deepEqual(extraction.domains, ["claude.ai"]);
    assert.equal(extraction.ready([]), false);
    assert.equal(extraction.ready(cookies), true);
    for (const [origin, pathname, ready] of [["https://claude.ai", "/login", false], ["https://other.example", "/new", false], ["https://claude.ai", "/new", true]]) {
      const metadata = runInNewContext(extraction.metadataExpression, {location: {origin, pathname, href: origin + pathname}});
      assert.equal(Object.keys(metadata).length > 0, ready);
    }
    assert.equal(await extraction.verify(cookies, {url: "https://claude.ai/new"}), true);
    return {cookies, metadata: {url: "https://claude.ai/new"}};
  });
  assert.deepEqual(await auth.extractClaude(), {service: "claude", identity: {workspaces: [{id: organizations[0].uuid, name: "Personal"}]}});
  assert.deepEqual(saved, {service: "claude", values: cookies});
});

test("Claude credentials use home storage independently of repository cookies", async () => {
  const writes = [];
  const deleted = [];
  const storage = createCookiesCapability({exists: async path => path === "/legacy/claude_cookies.txt", readText: () => assert.fail("must not read legacy login"), writeText: async path => writes.push(path), delete: async path => deleted.push(path)}, () => "/home", () => "/legacy");
  assert.equal(await storage.loadSaved("claude"), null);
  await storage.save("claude", [], {});
  assert.deepEqual(writes, ["/home/.wire/auth/claude_cookies.txt"]);
  await storage.delete("claude");
  assert.deepEqual(deleted, []);
});
