import { describe, expect, it, vi } from "vitest";
import { markdownToSlackBlocks, slackBlocksToMarkdown, sendSlackMessage, editSlackMessage, lookupSlackUsers, slackService } from "../packages/provider-slack/src/slack.js";
import type { JsonObject, RuntimeCapabilities } from "wire-core";

const users = new Map<string, string>();
const section = (elements: JsonObject[]) => [{ type: "rich_text", elements: [{ type: "rich_text_section", elements }] }];
const text = (value: string, style: JsonObject) => ({ type: "text", text: value, style });
const roundtrip = (markdown: string) => markdownToSlackBlocks(slackBlocksToMarkdown(markdownToSlackBlocks(markdown), users));

function runtime(handler: (method: string, params: URLSearchParams) => JsonObject | Response) {
  const calls: { method: string; params: URLSearchParams }[] = [];
  const value = {
    cookies: { loadSaved: async () => [{ name: "d", value: "secret" }], metadata: async () => ({ origin: "https://example.slack.com", token: "token" }) },
    clock: { localTimezone: () => "UTC" },
    http: { request: async (url: string, init: RequestInit) => { const method = url.split("/api/")[1]!; const params = new URLSearchParams(init.body as string); calls.push({ method, params }); const result = handler(method, params); return result instanceof Response ? result : new Response(JSON.stringify(result)); } },
  } as unknown as RuntimeCapabilities;
  return { value, calls };
}

describe("Markdown to native Slack rich text", () => {
  it.each([
    ["**bold**", { bold: true }],
    ["_italic_", { italic: true }],
    ["~~strike~~", { strike: true }],
    ["***both***", { bold: true, italic: true }],
    ["~~**combined**~~", { bold: true, strike: true }],
    ["`code`", { code: true }],
  ])("converts %s to native styles", (markdown, style) => {
    expect(markdownToSlackBlocks(markdown)[0]!["elements"]).toEqual([{ type: "rich_text_section", elements: [text(markdown.replace(/[*_~`]/g, ""), style)] }]);
  });

  it.each([
    "**bold** and _italic_ and ~~strike~~",
    "**bold _nested italic_ bold**",
    "***bold italic*** and ~~**strike bold**~~",
    "Plain & < > \\*literal\\* \\[brackets\\] \\_underscore\\_",
    "`literal **not bold** <@U1> &amp;`",
    "`` one ` tick ``",
    "```ts\nconst x = '<@U1>';\nconst marker = '**literal**';\n```",
    "````\n```nested fence```\n````",
    "[a link](https://example.com/a_(b)?x=1&y=2)",
    "- first\n- second\n  - nested\n  - sibling\n- last",
    "3. third\n4. fourth\n   - child\n5. fifth",
    "> **quoted** and `code`\n> next line",
    "<@U123> <#C123> <!here> <!subteam^S123>",
    "Unicode 👩🏽‍💻 café 中文 and emoji 🎉",
    "before  \nafter",
    "**one** **two**",
    "prefix**bold**suffix",
    "**bold**_italic_~~strike~~",
  ])("preserves native content and formatting through Markdown: %s", (markdown) => {
    expect(roundtrip(markdown)).toEqual(markdownToSlackBlocks(markdown));
  });

  it("preserves code containing trailing newlines and triple backticks", () => {
    const blocks = [{ type: "rich_text", elements: [{ type: "rich_text_preformatted", elements: [{ type: "text", text: "```\ncode\n```\n" }] }] }];
    expect(markdownToSlackBlocks(slackBlocksToMarkdown(blocks, users))).toEqual(blocks);
  });

  it("keeps frontmatter and tables visible", () => {
    const blocks = markdownToSlackBlocks("---\ntitle: café\n---\n\n| A | B |\n| - | - |\n| x | y |");
    expect(JSON.stringify(blocks)).toContain("title: café");
    expect(JSON.stringify(blocks)).toContain("| x | y |");
  });

  it("renders a heading as bold text and tasks as visible checkboxes", () => {
    expect(markdownToSlackBlocks("# Heading")).toEqual(section([text("Heading", { bold: true })]));
    expect(JSON.stringify(markdownToSlackBlocks("- [x] done\n- [ ] todo"))).toContain("☑ ");
    expect(JSON.stringify(markdownToSlackBlocks("- [x] done\n- [ ] todo"))).toContain("☐ ");
  });

  it("preserves raw HTML as literal text", () => {
    expect(JSON.stringify(markdownToSlackBlocks("<script>alert(1)</script>"))).toContain("<script>alert(1)</script>");
  });

  it("rejects empty and oversized messages before networking", async () => {
    const mocked = runtime(() => { throw new Error("must not request"); });
    for (const markdown of ["", " \n", "x".repeat(40001)]) await expect(sendSlackMessage(mocked.value, "C1", markdown)).rejects.toThrow();
    expect(mocked.calls).toEqual([]);
  });
});

describe("native Slack to Markdown", () => {
  it("renders every table cell type with alignment, formatting, and escaped cell contents", () => {
    const table = { type: "table", column_settings: [null, { align: "center", is_wrapped: true }, { align: "right" }], rows: [
      [{ type: "raw_text", text: "Name | label" }, { type: "raw_text", text: "Details" }, { type: "raw_text", text: "Amount" }, { type: "raw_text", text: "Extra" }],
      [{ type: "raw_text", text: "*literal* \\| & <br>" }, section([text("bold", { bold: true }), text(" ", {}), { type: "user", user_id: "U1" }, text("\nnext\r\nline", {}), { type: "link", text: "a|b", url: "https://example.com/a|b" }])[0]!, { type: "raw_number", value: 1234.5, text: "$1,234.50" }, { type: "raw_text", text: "" }],
      [{ type: "raw_text", text: "short row" }],
    ] };
    expect(slackBlocksToMarkdown([table], new Map([["U1", "Alice"]]))).toBe([
      "| Name \\| label | Details | Amount | Extra |",
      "| :--- | :---: | ---: | :--- |",
      "| \\*literal\\* \\\\\\| & \\<br\\> | **bold** [@Alice](slack://user?id=U1)<br>next<br>line[a\\|b](<https://example.com/a\\|b>) | $1,234.50 |  |",
      "| short row |  |  |  |",
    ].join("\n"));
  });

  it("keeps multiline rich-text cells, lists, quotes, and code inside their table row", () => {
    const cell = { type: "rich_text", elements: [
      { type: "rich_text_section", elements: [text("first", {})] },
      { type: "rich_text_section", elements: [text("second", { italic: true })] },
      { type: "rich_text_list", style: "ordered", offset: 2, elements: [{ type: "rich_text_section", elements: [text("item", {})] }] },
      { type: "rich_text_quote", elements: [text("quote", {})] },
      { type: "rich_text_preformatted", elements: [text("a|b\n`tick`", {})] },
    ] };
    expect(slackBlocksToMarkdown([{ type: "table", rows: [[{ type: "raw_text", text: "Header" }], [cell]] }], users)).toBe(
      "| Header |\n| :--- |\n| first<br><br>*second*<br><br>3. item<br><br>> quote<br><br><pre><code>a&#124;b<br>&#96;tick&#96;</code></pre> |",
    );
  });

  it("renders header-only and empty tables", () => {
    expect(slackBlocksToMarkdown([{ type: "table", rows: [[{ type: "raw_text", text: "Header" }]] }], users)).toBe("| Header |\n| :--- |");
    expect(slackBlocksToMarkdown([{ type: "table", rows: [] }], users)).toBe("");
  });

  it("preserves literal pipes, backslashes, backticks, and HTML in table code", () => {
    const cell = section([text("a\\|b `tick` <br> &", { code: true })])[0]!;
    expect(slackBlocksToMarkdown([{ type: "table", rows: [[{ type: "raw_text", text: "Code" }], [cell]] }], users)).toBe(
      "| Code |\n| :--- |\n| <code>a&#92;&#124;b &#96;tick&#96; &#60;br&#62; &#38;</code> |",
    );
  });

  it.each(["---", "===", "#", "# heading", "- list", "+ list", "1. numbered", "2) numbered", "*literal*", "_literal_", "~literal~", "[link](url)", "<@U1>", "\\path", "&amp;", "foo_bar_baz", "a\nb", " leading "]) ("roundtrips literal text %s", (value) => {
    const markdown = slackBlocksToMarkdown(section([text(value, {})]), users);
    expect(markdownToSlackBlocks(markdown)).toEqual(section([text(value, {})]));
  });

  it("resolves mention names while retaining IDs for sending", () => {
    const blocks = section([{ type: "user", user_id: "U1", style: {} }]);
    const markdown = slackBlocksToMarkdown(blocks, new Map([["U1", "Alice [QA]"]]));
    expect(markdown).toContain("Alice \\[QA\\]");
    expect(markdownToSlackBlocks(markdown)).toEqual(blocks);
  });

  it("renders Slack message mentions as links to the original message", () => {
    const url = "https://example.slack.com/archives/C111/p1234567890000001";
    const mention = { type: "message_mention", channel_id: "C111", message_ts: "1234567890.000001", author_id: "U1", thread_ts: "1234567889.000001", text: url, url };
    expect(slackBlocksToMarkdown(section([mention]), users)).toBe(`[${url}](<${url}>)`);
  });

  it("renders attachment mentions with their label and original URL", () => {
    const url = "https://docs.google.com/spreadsheets/d/example/edit?gid=0#gid=0";
    expect(slackBlocksToMarkdown(section([{ type: "attachment_mention", text: "Review [sheet]", url }]), users)).toBe(`[Review \\[sheet\\]](<${url}>)`);
  });

  it("renders bot blocks, images, and buttons", () => {
    expect(slackBlocksToMarkdown([
      { type: "header", text: { type: "plain_text", text: "Report" } },
      { type: "section", fields: [{ type: "plain_text", text: "Field" }, { type: "plain_text", text: "Value" }] },
      { type: "image", image_url: "https://example.com/image.png", alt_text: "Image" },
      { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Open" }, url: "https://example.com" }] },
    ], users)).toContain("[Open](<https://example.com>)");
  });
});

describe("Slack sending and reading", () => {
  it("downloads original attachments with Slack authentication and preserves their metadata", async () => {
    const files = [
      { id: "F1", name: "image.png", mimetype: "image/png", url_private: "https://files.slack.com/files-pri/T-F1/image.png", original_w: 1000 },
      { id: "F2", name: "image.png", mimetype: "image/png", url_private: "https://files.slack.com/files-pri/T-F2/image.png" },
      { id: "F3", name: "diagram.html", mimetype: "text/html", url_private: "https://files.slack.com/files-pri/T-F3/diagram.html" },
    ];
    const mocked = runtime(() => ({ messages: [{ ts: "1234567890.000001", username: "Bot", text: "diagrams", files }] }));
    const url = "https://example.slack.com/archives/C1/p1234567890000001";
    const fetched = await slackService.fetch(mocked.value, url, slackService.parse(new URL(url)));
    expect(fetched.markdown).toContain(`![image.png](<${files[0]!.url_private}>)`);
    expect(fetched.data["messages"]).toMatchObject([{ files: [{ id: "F1", original_w: 1000 }, { id: "F2" }, { id: "F3" }] }]);
    const saved = new Map<string, Uint8Array>();
    const request = vi.fn(async (url: string, init: RequestInit) => {
      expect(init).toMatchObject({ headers: { authorization: "Bearer token", cookie: "d=secret" }, redirect: "manual" });
      const file = files.find((file) => file.url_private === url)!;
      return new Response(file.id, { headers: { "content-type": file.mimetype } });
    });
    const input = { ...mocked.value, http: { request }, filesystem: {
      ...mocked.value.filesystem,
      exists: async (path: string) => saved.has(path),
      readBytes: async (path: string) => saved.get(path)!,
      writeBytes: async (path: string, contents: Uint8Array) => { saved.set(path, contents); },
    } };
    const result = await slackService.materialize!(input, fetched, "/notes/thread.md");
    expect(saved.size).toBe(3);
    expect([...saved.keys()].every((path) => path.startsWith("/notes/thread.assets/"))).toBe(true);
    expect([...saved.values()].map((value) => Buffer.from(value).toString())).toEqual(["F1", "F2", "F3"]);
    expect(result.markdown.match(/!\[image.png\]\(<file:\/\/\/notes\/thread.assets\/[^>]+>\)/g)).toHaveLength(2);
    expect(result.markdown).toContain("- [diagram.html](<file:///notes/thread.assets/");
    expect((await slackService.materialize!(input, fetched, "/notes/thread.md", result.data)).markdown).toBe(result.markdown);
    expect(request).toHaveBeenCalledTimes(3);
    saved.delete([...saved.keys()][0]!);
    await slackService.materialize!(input, fetched, "/notes/thread.md", result.data);
    expect(request).toHaveBeenCalledTimes(4);
    saved.set([...saved.keys()][0]!, Buffer.from("local edits"));
    await expect(slackService.materialize!(input, fetched, "/notes/thread.md")).rejects.toThrow("Local attachment edits exist");
  });

  it.each([
    ["https://example.com/image.png", 200, "image/png", "Unexpected Slack attachment download host"],
    ["https://files.slack.com/image.png", 302, "text/html", "Slack attachment download failed: 302"],
    ["https://files.slack.com/image.png", 403, "text/html", "Slack attachment download failed: 403"],
    ["https://files.slack.com/image.png", 200, "text/html", "slack cookie authentication"],
  ])("does not save an unauthenticated or unsafe attachment (%s, %s, %s)", async (url, status, contentType, error) => {
    const mocked = runtime(() => ({}));
    const writeBytes = vi.fn();
    const request = vi.fn(async () => new Response("login", { status, headers: { "content-type": contentType } }));
    const input = { ...mocked.value, http: { request }, filesystem: { ...mocked.value.filesystem, exists: async () => false, readBytes: vi.fn(), writeBytes } };
    const document = { title: "Thread", markdown: `![image.png](<${url}>)`, data: { messages: [{ files: [{ name: "image.png", mimetype: "image/png", url }] }] } };
    await expect(slackService.materialize!(input, document, "/notes/thread.md")).rejects.toThrow(error);
    expect(writeBytes).not.toHaveBeenCalled();
    if (url.startsWith("https://example.com")) expect(request).not.toHaveBeenCalled();
  });

  it("paginates channel names and posts native blocks without unfurling", async () => {
    const mocked = runtime((method, params) => {
      if (method === "search.modules.channels") return params.get("page") === "2" ? { items: [{ id: "C1", name: "kamil-reviews" }], pagination: { page_count: 2 } } : { items: [{ id: "C2", name: "kamil-reviews-other" }], pagination: { page_count: 2 } };
      if (method === "chat.postMessage") { expect(params.get("channel")).toBe("C1"); expect(JSON.parse(params.get("blocks")!)).toEqual(markdownToSlackBlocks("**Hello**")); expect(params.get("unfurl_links")).toBe("false"); expect(params.has("thread_ts")).toBe(false); return { ok: true, channel: "C1", ts: "1234567890.000001" }; }
      throw new Error(method);
    });
    expect(await sendSlackMessage(mocked.value, "#kamil-reviews", "**Hello**")).toMatchObject({ channel: "C1", ts: "1234567890.000001" });
    expect(mocked.calls.map((call) => call.method)).toEqual(["search.modules.channels", "search.modules.channels", "chat.postMessage"]);
  });

  it.each(["U1", "W1"])("opens a DM for user ID %s before posting", async (user) => {
    const mocked = runtime((method, params) => {
      if (method === "conversations.open") { expect(params.get("users")).toBe(user); return { channel: { id: "D1" } }; }
      if (method === "chat.postMessage") { expect(params.get("channel")).toBe("D1"); return { channel: "D1", ts: "1234567890.000001" }; }
      throw new Error(method);
    });
    expect(await sendSlackMessage(mocked.value, user, "Hello")).toMatchObject({ channel: "D1" });
    expect(mocked.calls.map((call) => call.method)).toEqual(["conversations.open", "chat.postMessage"]);
  });

  it("resolves an exact @username across pages before opening a DM", async () => {
    const mocked = runtime((method, params) => {
      if (method === "users.list") return params.get("cursor") === "next" ? { members: [{ id: "U1", name: "alice" }], response_metadata: { next_cursor: "" } } : { members: [{ id: "U2", name: "alice-other" }, { id: "U3", name: "alice", deleted: true }], response_metadata: { next_cursor: "next" } };
      if (method === "conversations.open") { expect(params.get("users")).toBe("U1"); return { channel: { id: "D1" } }; }
      if (method === "chat.postMessage") { expect(params.get("channel")).toBe("D1"); return { channel: "D1", ts: "1234567890.000001" }; }
      throw new Error(method);
    });
    expect(await sendSlackMessage(mocked.value, "@alice", "Hello")).toMatchObject({ channel: "D1" });
    expect(mocked.calls.map((call) => call.method)).toEqual(["users.list", "users.list", "conversations.open", "chat.postMessage"]);
  });

  it.each([{ members: [] }, { members: [{ id: "U1", name: "alice" }, { id: "U2", name: "alice" }] }])("does not send to missing or ambiguous users", async ({ members }) => {
    const mocked = runtime(() => ({ members }));
    await expect(sendSlackMessage(mocked.value, "@alice", "Hello")).rejects.toThrow("Expected one Slack user");
    expect(mocked.calls.map((call) => call.method)).toEqual(["users.list"]);
  });

  it("does not post when opening a DM fails", async () => {
    const mocked = runtime(() => ({ ok: false, error: "user_not_found" }));
    await expect(sendSlackMessage(mocked.value, "U1", "Hello")).rejects.toThrow("user_not_found");
    expect(mocked.calls.map((call) => call.method)).toEqual(["conversations.open"]);
  });

  it("replies to a thread URL", async () => {
    const mocked = runtime((method, params) => {
      if (method === "conversations.replies") return { messages: [{ ts: "1234567890.000001" }] };
      if (method === "chat.postMessage") { expect(params.get("thread_ts")).toBe("1234567890.000001"); return { channel: "C1", ts: "1234567891.000001" }; }
      throw new Error(method);
    });
    expect(await sendSlackMessage(mocked.value, "https://example.slack.com/archives/C1/p1234567890000001", "Reply")).toMatchObject({ thread_ts: "1234567890.000001" });
  });

  it("reports Slack failures and never retries posting", async () => {
    const mocked = runtime(() => ({ ok: false, error: "not_in_channel" }));
    await expect(sendSlackMessage(mocked.value, "C1", "Hi")).rejects.toThrow("not_in_channel");
    expect(mocked.calls).toHaveLength(1);
  });

  it.each(["https://example.slack.com/archives/C1", "https://app.slack.com/client/T1/C1"]) ("recognizes channel URLs %s", (url) => {
    expect(slackService.matches(new URL(url))).toBe(true);
    expect(slackService.parse(new URL(url))).toMatchObject({ channel_id: "C1", identifier: "C1" });
  });

  it("resumes the same history page and thread after throttling", async () => {
    vi.useFakeTimers();
    try {
      const parent = { ts: "1234567890.000001", username: "Bot", text: "parent", reply_count: 1 };
      const replies = [
        { messages: [parent], response_metadata: { next_cursor: "page2" } },
        new Response("Too many requests", { status: 429, headers: { "Retry-After": "5" } }),
        { messages: [] },
        { ok: false, error: "ratelimited" },
        { messages: [parent, { ts: "1234567891.000001", username: "Bot", text: "reply" }] },
      ];
      const mocked = runtime(() => replies.shift()!);
      const url = "https://example.slack.com/archives/C1";
      const pending = slackService.fetch(mocked.value, url, slackService.parse(new URL(url)));
      await vi.advanceTimersByTimeAsync(4999);
      expect(mocked.calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1001);
      expect((await pending).markdown).toContain("reply");
      expect(mocked.calls.map(({ method, params }) => [method, params.get("cursor"), params.get("ts")])).toEqual([
        ["conversations.history", null, null], ["conversations.history", "page2", null], ["conversations.history", "page2", null],
        ["conversations.replies", null, parent.ts], ["conversations.replies", null, parent.ts],
      ]);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    [429, null, "HTTP 429"],
    [200, { ok: false, error: "ratelimited" }, "ratelimited"],
  ] as const)("reports the server delay when a Slack read stops (%s)", async (status, body, reason) => {
    const mocked = runtime(() => new Response(JSON.stringify(body), { status, headers: { "Retry-After": "180" } }));
    const url = "https://example.slack.com/archives/C1";
    await expect(slackService.fetch(mocked.value, url, slackService.parse(new URL(url))))
      .rejects.toThrow(`Slack API conversations.history failed: ${reason} (Retry-After: 180)`);
    expect(mocked.calls).toHaveLength(1);
  });

  it("reports the final Retry-After after exhausting read retries", async () => {
    const mocked = runtime(() => new Response(null, { status: 429, headers: { "Retry-After": "0" } }));
    const url = "https://example.slack.com/archives/C1";
    await expect(slackService.fetch(mocked.value, url, slackService.parse(new URL(url))))
      .rejects.toThrow("HTTP 429 (Retry-After: 0)");
    expect(mocked.calls).toHaveLength(4);
  });

  it("does not retry rate-limited writes", async () => {
    const mocked = runtime(() => new Response("Too many requests", { status: 429, headers: { "Retry-After": "0" } }));
    await expect(sendSlackMessage(mocked.value, "C1", "Hello")).rejects.toThrow("HTTP 429");
    expect(mocked.calls.map(({ method }) => method)).toEqual(["chat.postMessage"]);
  });

  it("reads paginated channel history in chronological order with native formatting", async () => {
    const mocked = runtime((method, params) => {
      if (method === "conversations.history") return params.has("cursor") ? { messages: [{ ts: "1234567890.000001", username: "Bot", text: "old" }], response_metadata: { next_cursor: "" } } : { messages: [{ ts: "1234567891.000001", username: "Bot", text: "new", blocks: section([text("new", { bold: true })]) }], response_metadata: { next_cursor: "next" } };
      throw new Error(method);
    });
    const url = "https://example.slack.com/archives/C1";
    const fetched = await slackService.fetch(mocked.value, url, slackService.parse(new URL(url)));
    expect(fetched.markdown).toContain("**new**");
    expect(fetched.markdown.indexOf("old")).toBeLessThan(fetched.markdown.indexOf("**new**"));
  });

  it.each(["https://example.slack.com/archives/C1", "https://example.slack.com/archives/C1/p1234567890000001"])("reads tables in messages and attachments through %s", async (url) => {
    const table = { type: "table", column_settings: [{ is_wrapped: true }], rows: [[{ type: "raw_text", text: "Owner" }], [section([{ type: "user", user_id: "U1" }])[0]!]] };
    const mocked = runtime((method) => {
      if (method === "users.info") return { user: { name: "alice", profile: { real_name: "Alice" } } };
      if (method === "conversations.history" || method === "conversations.replies") return { messages: [
        { ts: "1234567890.000001", username: "Bot", text: "Table", blocks: [table] },
        { ts: "1234567891.000001", username: "Bot", text: "Attachment", attachments: [{ blocks: [table] }] },
      ] };
      throw new Error(method);
    });
    const fetched = await slackService.fetch(mocked.value, url, slackService.parse(new URL(url)));
    expect(fetched.markdown.match(/\| \[@Alice\]\(slack:\/\/user\?id=U1\) \|/g)).toHaveLength(2);
    expect(mocked.calls.filter(({ method }) => method === "users.info")).toHaveLength(1);
    expect(fetched.data["messages"]).toMatchObject([{ blocks: [table] }, { attachments: [{ blocks: [table] }] }]);
  });
});

describe("Slack conversion regressions", () => {
  it("does not look up literal mentions inside native code", async () => {
    const mocked = runtime((method) => {
      expect(method).toBe("conversations.replies");
      return { messages: [{ ts: "1234567890.000001", username: "Bot", text: "`<@U404>`", blocks: section([text("<@U404>", { code: true })]) }] };
    });
    const url = "https://example.slack.com/archives/C1/p1234567890000001";
    expect((await slackService.fetch(mocked.value, url, slackService.parse(new URL(url)))).markdown).toContain("`<@U404>`");
  });

  it("keeps escaped mentions literal beside real mentions", () => {
    expect(markdownToSlackBlocks("\\<@U1> and <@U1>")).toEqual(section([text("<@U1> and ", {}), { type: "user", user_id: "U1", style: {} }]));
  });

  it.each(["**a**_b_", "_a_**b**", "**a _b_ c**", "~~_a **b** c_~~", "**a**\\*b\\***c**", "a**b**c", "a_b_c", "[**styled** link](https://example.com)"])("preserves mixed formatting: %s", (markdown) => {
    expect(roundtrip(markdown)).toEqual(markdownToSlackBlocks(markdown));
  });

  it.each(["unclosed **bold", "unclosed `code", "[broken](", "\\", "````\n```", "~~~js\nconsole.log(1)\n~~~", "[link](<https://example.com/a)b>)", "# café\r\n\r\n| A | B |\r\n| - | - |\r\n| é | x |"])("does not lose malformed or escaped content: %s", (markdown) => {
    expect(roundtrip(markdown)).toEqual(markdownToSlackBlocks(markdown));
  });

  for (const bold of [false, true]) for (const italic of [false, true]) for (const strike of [false, true]) for (const code of [false, true]) {
    it(`roundtrips combined native styles ${JSON.stringify({ bold, italic, strike, code })}`, () => {
      const style = Object.fromEntries(Object.entries({ bold, italic, strike, code }).filter(([, value]) => value));
      const blocks = section([text("A [bracket] *star* _word_ `tick` & café", style)]);
      expect(markdownToSlackBlocks(slackBlocksToMarkdown(blocks, users))).toEqual(blocks);
    });
  }

  it("uses the parent timestamp from reply permalinks", async () => {
    const mocked = runtime((method, params) => {
      if (method === "conversations.replies") { expect(params.get("ts")).toBe("1234567890.000001"); return { messages: [{ ts: "1234567890.000001", thread_ts: "1234567890.000001" }] }; }
      if (method === "chat.postMessage") { expect(params.get("thread_ts")).toBe("1234567890.000001"); return { channel: "C1", ts: "1234567892.000001" }; }
      throw new Error(method);
    });
    await sendSlackMessage(mocked.value, "https://example.slack.com/archives/C1/p1234567891000001?thread_ts=1234567890.000001", "Reply to reply");
  });

  it("reads channel threads with pagination without duplicating the parent", async () => {
    const parent = { ts: "1234567890.000001", username: "Bot", text: "parent", reply_count: 2 };
    const mocked = runtime((method, params) => {
      if (method === "conversations.history") return { messages: [parent] };
      if (method === "conversations.replies") return params.has("cursor") ? { messages: [{ ts: "1234567892.000001", thread_ts: parent.ts, username: "Bot", text: "last reply" }], response_metadata: { next_cursor: "" } } : { messages: [parent, { ts: "1234567891.000001", thread_ts: parent.ts, username: "Bot", text: "first reply" }], response_metadata: { next_cursor: "page2" } };
      throw new Error(method);
    });
    const url = "https://example.slack.com/archives/C1";
    const fetched = await slackService.fetch(mocked.value, url, slackService.parse(new URL(url)));
    expect(fetched.markdown.match(/parent/g)).toHaveLength(1);
    expect(fetched.markdown).toContain("last reply");
    expect(fetched.markdown).toContain("[Thread](https://example.slack.com/archives/C1/p1234567890000001)");
  });

  it("renders legacy bot attachments", async () => {
    const mocked = runtime(() => ({ messages: [{ ts: "1234567890.000001", username: "Bot", text: "", attachments: [{ title: "Build", title_link: "https://example.com", text: "*Passed*", fields: [{ title: "Commit", value: "`abc`" }] }] }] }));
    const url = "https://example.slack.com/archives/C1/p1234567890000001";
    const fetched = await slackService.fetch(mocked.value, url, slackService.parse(new URL(url)));
    expect(fetched.markdown).toContain("[Build](<https://example.com>)");
    expect(fetched.markdown).toContain("**Passed**");
    expect(fetched.markdown).toContain("**Commit**: `abc`");
  });

  it("previews a static select as text and keeps the rest of the thread", async () => {
    const option = { text: { type: "plain_text", text: "Resolved" }, value: "change_incident" };
    const menu = { type: "static_select", placeholder: { type: "plain_text", text: "Change status" }, options: [option] };
    const parent = { ts: "1234567890.000001", username: "Bot", text: "", blocks: [{ type: "actions", elements: [menu] }] };
    const reply = { ts: "1234567891.000001", username: "Bot", text: "Follow-up", attachments: [{ blocks: [{ type: "section", accessory: { ...menu, initial_option: option } }] }] };
    const mocked = runtime((method) => { expect(method).toBe("conversations.replies"); return { messages: [parent, reply] }; });
    const url = "https://example.slack.com/archives/C1/p1234567890000001";
    const fetched = await slackService.fetch(mocked.value, url, slackService.parse(new URL(url)));
    expect(fetched.markdown).toContain("Dropdown (read-only): Change status");
    expect(fetched.markdown).toContain("Follow-up");
    expect(fetched.markdown).toContain("Dropdown (read-only): Resolved");
    expect(fetched.markdown).not.toContain("change_incident");
  });
});

describe("Slack links and message boundaries", () => {
  it("retains styles within a link label", () => {
    expect(markdownToSlackBlocks("[**bold** and _italic_](https://example.com)")).toEqual(section([
      { type: "link", url: "https://example.com", text: "bold", style: { bold: true } },
      { type: "link", url: "https://example.com", text: " and ", style: {} },
      { type: "link", url: "https://example.com", text: "italic", style: { italic: true } },
    ]));
  });
  it.each(["javascript:alert(1)", "data:text/html,bad", "file:///private/file"])("rejects unsupported link protocols: %s", (url) => {
    expect(() => markdownToSlackBlocks(`[link](<${url}>)`)).toThrow("Unsupported Slack link protocol");
  });
  it.each(["https://evil.example/archives/C1/p1234567890000001", "https://example.slack.com.evil.test/archives/C1/p1234567890000001"])("does not send to non-Slack URLs: %s", async (url) => {
    const mocked = runtime(() => { throw new Error("Unexpected request"); });
    await expect(sendSlackMessage(mocked.value, url, "Hello")).rejects.toThrow("Unsupported Slack destination");
    expect(mocked.calls).toEqual([]);
  });
  it("does not reinterpret code or escaped syntax in notification text", async () => {
    const mocked = runtime((method, params) => {
      if (method === "chat.postMessage") { expect(params.get("mrkdwn")).toBe("false"); expect(params.get("parse")).toBe("none"); return { channel: "C1", ts: "1234567890.000001" }; }
      throw new Error(method);
    });
    await sendSlackMessage(mocked.value, "C1", "`<@U1>` and \\<@U1\\>");
  });
});


it("escapes literal Markdown in native link labels", () => {
  const blocks = section([{ type: "link", url: "https://example.com", text: "*literal* _label_ [QA]", style: {} }]);
  expect(markdownToSlackBlocks(slackBlocksToMarkdown(blocks, users))).toEqual(blocks);
});


it("does not turn escaped legacy mention text into a live mention", () => {
  const markdown = slackBlocksToMarkdown([{ type: "mrkdwn", text: "&lt;@U1&gt; and &amp;lt;" }], users);
  expect(markdown).toBe("\\<@U1\\> and &lt;");
  expect(markdownToSlackBlocks(markdown)).toEqual(section([text("<@U1> and &lt;", {})]));
});


it("sends to workspace permalinks using an Enterprise session without forwarding credentials", async () => {
  const mocked = runtime((method, params) => {
    if (method === "conversations.replies") return { messages: [{ ts: "1234567890.000001" }] };
    if (method === "chat.postMessage") { expect(params.get("channel")).toBe("C1"); return { channel: "C1", ts: "1234567891.000001" }; }
    throw new Error(method);
  });
  await expect(sendSlackMessage(mocked.value, "https://example.enterprise.slack.com/archives/C1/p1234567890000001", "Reply")).resolves.toMatchObject({ thread_ts: "1234567890.000001" });
});


describe("email lookup, mentions, and threads", () => {
  it("looks up exact emails and paginates name matches without choosing one", async () => {
    const mocked = runtime((method, params) => {
      if (method === "users.list") return params.has("cursor") ? { members: [{ id: "U2", real_name: "Alice Jones" }], response_metadata: { next_cursor: "" } } : { members: [{ id: "U1", real_name: "Alice Smith", profile: { email: "alice@example.com" } }, { id: "U3", real_name: "Alice Old", deleted: true }], response_metadata: { next_cursor: "next" } };
      throw new Error(method);
    });
    expect(await lookupSlackUsers(mocked.value, "alice@example.com")).toMatchObject([{ id: "U1" }]);
    expect(await lookupSlackUsers(mocked.value, "alice")).toMatchObject([{ id: "U1" }, { id: "U2" }]);
  });

  it("resolves repeated email mentions once before posting any thread section", async () => {
    const markdown = "**Hello [@Alice](mailto:alice@example.com)**\n\n---\n\n- [@Alice](mailto:alice@example.com)\n- [Email](mailto:alice@example.com)\n- `[@Alice](mailto:alice@example.com)`";
    let posted = 0;
    const mocked = runtime((method, params) => {
      if (method === "users.list") return { members: [{ id: "U1", profile: { email: "alice@example.com" } }] };
      if (method === "chat.postMessage") {
        posted += 1;
        const blocks = JSON.parse(params.get("blocks")!);
        expect(JSON.stringify(blocks)).toContain('"type":"user","user_id":"U1"');
        if (posted === 1) { expect(params.has("thread_ts")).toBe(false); expect(JSON.stringify(blocks)).toContain('"bold":true'); }
        else { expect(params.get("thread_ts")).toBe("1234567890.000001"); expect(JSON.stringify(blocks)).toContain('"url":"mailto:alice@example.com","text":"Email"'); expect(JSON.stringify(blocks)).toContain('"code":true'); }
        return { channel: "C1", ts: `1234567890.00000${posted}` };
      }
      throw new Error(method);
    });
    const result = await sendSlackMessage(mocked.value, "C1", markdown);
    expect(result.replies).toHaveLength(1);
    expect(mocked.calls.map((call) => call.method)).toEqual(["users.list", "chat.postMessage", "chat.postMessage"]);
  });

  it("rejects an unresolved mention in a later section before writing", async () => {
    const mocked = runtime(() => ({ members: [] }));
    await expect(sendSlackMessage(mocked.value, "C1", "First\n\n---\n\n[@Unknown](mailto:missing@example.com)")).rejects.toThrow("Expected one Slack user");
    expect(mocked.calls.map((call) => call.method)).toEqual(["users.list"]);
  });

  it.each(["```\n---\n```", "---\ntitle: metadata\n---\n\nBody", "> ---", "- list\n\n  ---", "Heading\n---", "Before\n\n***\n\nAfter"])("does not split non-separator Markdown: %s", async (markdown) => {
    const mocked = runtime((method) => { expect(method).toBe("chat.postMessage"); return { channel: "C1", ts: "1234567890.000001" }; });
    const result = await sendSlackMessage(mocked.value, "C1", markdown);
    expect(result.replies).toBeUndefined();
    expect(mocked.calls).toHaveLength(1);
  });

  it("edits the selected reply, then appends sections to its parent thread", async () => {
    const mocked = runtime((method, params) => {
      if (method === "conversations.replies") return { messages: [{ ts: "1234567890.000001" }, { ts: "1234567891.000001", thread_ts: "1234567890.000001" }] };
      if (method === "chat.update") { expect(params.get("ts")).toBe("1234567891.000001"); expect(params.has("thread_ts")).toBe(false); return { channel: "C1", ts: "1234567891.000001" }; }
      if (method === "chat.postMessage") { expect(params.get("thread_ts")).toBe("1234567890.000001"); return { channel: "C1", ts: "1234567892.000001" }; }
      throw new Error(method);
    });
    const result = await editSlackMessage(mocked.value, "https://example.slack.com/archives/C1/p1234567891000001?thread_ts=1234567890.000001", "Edited\n\n---\n\nAdded");
    expect(result.replies).toHaveLength(1);
    expect(mocked.calls.map((call) => call.method)).toEqual(["conversations.replies", "chat.update", "chat.postMessage"]);
  });

  it("refuses to replace a dropdown on the targeted reply, before updating or posting", async () => {
    const mocked = runtime((method, params) => {
      expect(method).toBe("conversations.replies");
      expect(params.get("oldest")).toBe("1234567891.000001");
      expect(params.get("latest")).toBe("1234567891.000001");
      expect(params.get("inclusive")).toBe("true");
      return { messages: [{ ts: "1234567890.000001" }, { ts: "1234567891.000001", attachments: [{ blocks: [{ type: "actions", elements: [{ type: "static_select" }] }] }] }] };
    });
    await expect(editSlackMessage(mocked.value, "https://example.slack.com/archives/C1/p1234567891000001?thread_ts=1234567890.000001", "Replace it\n\n---\n\nReply")).rejects.toThrow(/static select/);
    expect(mocked.calls).toHaveLength(1);
  });

  it("reports completed messages on a partial failure without retrying", async () => {
    let posted = 0;
    const mocked = runtime(() => ++posted === 1 ? { channel: "C1", ts: "1234567890.000001" } : { ok: false, error: "rate_limited" });
    await expect(sendSlackMessage(mocked.value, "C1", "First\n\n---\n\nSecond\n\n---\n\nThird")).rejects.toThrow("https://example.slack.com/archives/C1/p1234567890000001");
    expect(mocked.calls).toHaveLength(2);
  });
});
