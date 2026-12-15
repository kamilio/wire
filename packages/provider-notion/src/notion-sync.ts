import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, extname, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { AddMarkdown, DownloadedDocument, DownloadWriter, FetchedDocument, JsonObject, JsonValue, Source, SynchronizedDocument, UploadedDocument } from "wire-core";
import { WireMergeConflict, markdownFilename, stableJsonCompact, stableJsonPretty } from "wire-core";
import type { RuntimeCapabilities } from "wire-core";

export type NotionRichText = JsonValue[][];
export type NotionBlock = Readonly<{ type: string; content: string; properties: JsonObject; rich_text: NotionRichText; indent: number }>;
export type NotionTree = Readonly<{ id: string; block: JsonObject; children: readonly NotionTree[] }>;
export type NotionOperation = Readonly<{ pointer: JsonObject; path: readonly JsonValue[]; command: string; args: JsonValue }>;
export type NotionSidecarBlock = Readonly<{ id: string; path: readonly number[]; type: string; hash: string; snapshot: JsonObject }>;
export type NotionDiffSummary = Readonly<{ inserted: number; updated: number; deleted: number; moved: number }>;
type HtmlAsset = { source: string; path: string; hash: string };
type HtmlEmbed = { source: string; block_id: string; space_id: string };
type Attachment = HtmlEmbed & { name: string };
type AttachmentAsset = { source: string; path: string };
const attachmentTypes = new Set(["file", "pdf", "audio", "video", "image"]);
type UserMentions = Readonly<Record<string, string>>;
type EmailMentions = Record<string, string>;

function object(value: JsonValue): JsonObject { return value as JsonObject; }
function array(value: JsonValue): JsonValue[] { return value as JsonValue[]; }
function text(value: JsonValue): string { return value as string; }
function notionAuthError(): Error { return new Error("notion cookie authentication is missing or expired. Run `wire notion login` once; other commands reuse saved cookies."); }
function richTextText(value: JsonValue): string { return (value as JsonValue[][]).map((segment) => segment[0] as string).join(""); }
function titleRichText(value: string): NotionRichText { return value === "" ? [] : [[value]]; }
function pointer(id: string, spaceId: string): JsonObject { return { table: "block", id, spaceId }; }
function formatBlockId(id: string): string { return id.length === 32 ? `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}` : id; }
function compact(value: JsonValue): string { return stableJsonCompact(value); }
function hash(value: JsonValue): string { return `sha256:${createHash("sha256").update(compact(value)).digest("hex")}`; }
function clone<T extends JsonValue>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
function escapeHtml(value: string): string { return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function unescapeHtml(value: string): string { return value.replace(/&quot;/g, "\"").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"); }
function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function inlineCode(value: string): string {
  const longest = Math.max(0, ...[...value.matchAll(/`+/g)].map((match) => match[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}${value}${ticks}`;
}

function escapeInlineMarkdown(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\*/g, "\\*").replace(/~/g, "\\~").replace(/`/g, "\\`").replace(/\[/g, "\\[").replace(/\]/g, "\\]");
}

function unescapeInlineMarkdown(value: string): string {
  return value.replace(/\\([\\*~[\]()])/g, "$1");
}

function escaped(value: string, index: number): boolean {
  let count = 0;
  for (let position = index - 1; position >= 0 && value[position] === "\\"; position -= 1) count += 1;
  return count % 2 === 1;
}

function closingDelimiter(value: string, start: number, delimiter: string): number {
  for (let index = start; index < value.length; index += 1) if (!escaped(value, index) && value.startsWith(delimiter, index)) return index;
  return -1;
}

function markdownLink(value: string): { label: string; url: string; length: number } | null {
  if (!value.startsWith("[")) return null;
  const labelEnd = closingDelimiter(value, 1, "]");
  if (labelEnd === -1 || value[labelEnd + 1] !== "(") return null;
  let depth = 0;
  for (let index = labelEnd + 2; index < value.length; index += 1) {
    if (escaped(value, index)) continue;
    if (value[index] === "(") depth += 1;
    else if (value[index] === ")") {
      if (depth === 0) return { label: value.slice(1, labelEnd), url: value.slice(labelEnd + 2, index), length: index + 1 };
      depth -= 1;
    }
  }
  return null;
}

function normalizeMarks(marks: readonly JsonValue[]): JsonValue[] {
  return marks.filter((mark) => Array.isArray(mark) && mark.length > 0 && array(mark)[0] !== "m").map((mark) => clone(mark)).sort((left, right) => compact(left).localeCompare(compact(right)));
}

function renderMarks(marks: readonly JsonValue[]): JsonValue[] {
  const priority = new Map<string, number>([["c", 0], ["_", 1], ["h", 2], ["e", 3], ["p", 4], ["u", 5], ["d", 6], ["s", 7], ["i", 8], ["b", 9], ["a", 10]]);
  return [...marks].sort((left, right) => priority.get(array(left)[0] as string)! - priority.get(array(right)[0] as string)! || compact(left).localeCompare(compact(right)));
}

function normalizeRichText(value: JsonValue): JsonValue {
  const output: JsonValue[][] = [];
  for (const raw of value as JsonValue[][]) {
    const content = text(raw[0]!).replace(/\r\n?/g, "\n");
    if (content === "") continue;
    const marks = raw.length > 1 ? normalizeMarks(raw[1] as JsonValue[]) : [];
    if (marks.length > 0 && content.match(/^ +/) !== null) output.push([content.match(/^ +/)![0]]);
    const trimmedContent = marks.length === 0 ? content : content.replace(/^ +| +$/g, "");
    const segment: JsonValue[] = marks.length === 0 ? [trimmedContent] : [trimmedContent, marks];
    if (trimmedContent === "") continue;
    const previous = output[output.length - 1];
    if (previous !== undefined && compact(previous[1] ?? []) === compact(segment[1] ?? [])) previous[0] = `${previous[0] as string}${trimmedContent}`;
    else output.push(segment);
    if (marks.length > 0 && content.match(/ +$/) !== null) output.push([content.match(/ +$/)![0]]);
  }
  while (output.length > 0 && text(output[0]![0]!).trim() === "") output.shift();
  while (output.length > 0 && text(output[output.length - 1]![0]!).trim() === "") output.pop();
  if (output.length > 0) output[0]![0] = text(output[0]![0]!).replace(/^ +/, "");
  if (output.length > 0) output[output.length - 1]![0] = text(output[output.length - 1]![0]!).replace(/ +$/, "");
  return output;
}

function parseInline(value: string): NotionRichText {
  const segments: NotionRichText = [];
  let rest = value;
  const push = (content: string, marks: JsonValue[] = []) => { if (content !== "") segments.push(marks.length === 0 ? [content] : [content, marks]); };
  const pushMarked = (content: string, mark: JsonValue) => {
    for (const segment of parseInline(content)) {
      const marks = normalizeMarks([...((segment[1] as JsonValue[] | undefined) ?? []), mark]);
      push(segment[0] as string, marks);
    }
  };
  while (rest.length > 0) {
    if (rest.startsWith("\\")) {
      push(rest.length === 1 ? "\\" : rest[1]!);
      rest = rest.slice(rest.length === 1 ? 1 : 2);
      continue;
    }
    const link = markdownLink(rest);
    if (link !== null) {
      pushMarked(link.label, ["a", link.url]);
      rest = rest.slice(link.length);
      continue;
    }
    const dateSpan = /^<span data-notion-date="([^"]+)">(.*?)<\/span>/.exec(rest);
    if (dateSpan !== null) {
      pushMarked(dateSpan[2]!, ["d", JSON.parse(unescapeHtml(dateSpan[1]!)) as JsonValue]);
      rest = rest.slice(dateSpan[0].length);
      continue;
    }
    const equationSpan = /^<span data-notion-equation="([^"]+)">(.*?)<\/span>/.exec(rest);
    if (equationSpan !== null) {
      pushMarked(equationSpan[2]!, ["e", unescapeHtml(equationSpan[1]!)]);
      rest = rest.slice(equationSpan[0].length);
      continue;
    }
    const mentionSpan = /^<span data-notion-mention="([pu])" data-notion-id="([^"]+)"(?: data-notion-space-id="([^"]+)")?>(.*?)<\/span>/.exec(rest);
    if (mentionSpan !== null) {
      pushMarked(mentionSpan[4]!, mentionSpan[1] === "p" ? ["p", unescapeHtml(mentionSpan[2]!), unescapeHtml(mentionSpan[3]!)] : ["u", unescapeHtml(mentionSpan[2]!)]);
      rest = rest.slice(mentionSpan[0].length);
      continue;
    }
    if (rest.startsWith("***")) {
      const end = closingDelimiter(rest, 3, "***");
      if (end !== -1) {
        for (const segment of parseInline(rest.slice(3, end))) {
          const marks = normalizeMarks([...((segment[1] as JsonValue[] | undefined) ?? []), ["b"], ["i"]]);
          push(segment[0] as string, marks);
        }
        rest = rest.slice(end + 3);
        continue;
      }
    }
    if (rest.startsWith("**")) {
      const end = closingDelimiter(rest, 2, "**");
      if (end !== -1) {
        pushMarked(rest.slice(2, end), ["b"]);
        rest = rest.slice(end + 2);
        continue;
      }
    }
    if (rest.startsWith("*")) {
      const end = closingDelimiter(rest, 1, "*");
      if (end !== -1) {
        pushMarked(rest.slice(1, end), ["i"]);
        rest = rest.slice(end + 1);
        continue;
      }
    }
    if (rest.startsWith("~~")) {
      const end = closingDelimiter(rest, 2, "~~");
      if (end !== -1) {
        pushMarked(rest.slice(2, end), ["s"]);
        rest = rest.slice(end + 2);
        continue;
      }
    }
    const patterns = [
      { match: /^`([^`]+)`/, mark: ["c"] as JsonValue },
      { match: /^<u>(.*?)<\/u>/, mark: ["_"] as JsonValue },
      { match: /^<span data-notion-color="([^"]+)">(.*?)<\/span>/, mark: null },
    ];
    let matched = false;
    for (const pattern of patterns) {
      const match = pattern.match.exec(rest);
      if (match === null) continue;
      if (pattern.mark !== null) {
        const mark = pattern.mark as JsonValue[];
        push(mark[0] === "c" ? match[1]! : unescapeInlineMarkdown(match[1]!), [pattern.mark]);
      }
      else push(unescapeInlineMarkdown(match[2]!), [["h", match[1]!]]);
      rest = rest.slice(match[0].length);
      matched = true;
      break;
    }
    if (matched) continue;
    const next = rest.search(/(\\|\*\*|\*|~~|`|\[|<u>|<span data-notion-(?:color|date|equation|mention)=)/);
    if (next === -1) {
      push(rest);
      rest = "";
    } else if (next === 0) {
      push(rest[0]!);
      rest = rest.slice(1);
    } else {
      push(rest.slice(0, next));
      rest = rest.slice(next);
    }
  }
  return segments;
}

function renderSegment(content: string, marks: readonly JsonValue[]): string {
  let rendered = marks.some((raw) => (raw as JsonValue[])[0] === "c") ? content : escapeInlineMarkdown(content);
  let link: string | null = null;
  for (const raw of renderMarks(marks)) {
    const mark = raw as JsonValue[];
    if (mark[0] === "c") rendered = inlineCode(rendered);
    else if (mark[0] === "s") rendered = `~~${rendered}~~`;
    else if (mark[0] === "i") rendered = `*${rendered}*`;
    else if (mark[0] === "b") rendered = `**${rendered}**`;
    else if (mark[0] === "a") link = mark[1] as string;
    else if (mark[0] === "_") rendered = `<u>${rendered}</u>`;
    else if (mark[0] === "h") rendered = `<span data-notion-color="${escapeHtml(mark[1] as string)}">${rendered}</span>`;
    else if (mark[0] === "e") rendered = `<span data-notion-equation="${escapeHtml(mark[1] as string)}">${rendered}</span>`;
    else if (mark[0] === "p" || mark[0] === "u") rendered = `<span data-notion-mention="${mark[0] as string}" data-notion-id="${escapeHtml(mark[1] as string)}"${mark[0] === "p" ? ` data-notion-space-id="${escapeHtml(mark[2] as string)}"` : ""}>${rendered}</span>`;
    else if (mark[0] === "d") rendered = `<span data-notion-date="${escapeHtml(compact(mark[1]!))}">${rendered}</span>`;
  }
  return link === null ? rendered : `[${rendered}](${link})`;
}

function renderRichText(value: JsonValue): string {
  return (normalizeRichText(value) as JsonValue[][]).map((segment) => renderSegment(text(segment[0]!), (segment[1] as JsonValue[] | undefined) ?? [])).join("");
}

function renderUserMentions(markdownText: string, mentions: UserMentions): string {
  let output = markdownText;
  for (const [userId, handle] of Object.entries(mentions)) {
    output = output.replace(new RegExp(`<span data-notion-mention="u" data-notion-id="${escapeRegExp(escapeHtml(userId))}">(.*?)</span>`, "g"), (_match, content: string) => content.replaceAll("‣", `@${handle}`));
  }
  return output;
}

function hydrateUserMentions(markdownText: string, mentions: UserMentions): string {
  let output = markdownText;
  for (const [userId, handle] of Object.entries(mentions)) {
    output = output.replace(new RegExp(`(?<![A-Za-z0-9_])@${escapeRegExp(handle)}(?![A-Za-z0-9_])`, "g"), `<span data-notion-mention="u" data-notion-id="${escapeHtml(userId)}">‣</span>`);
  }
  return output;
}

function baseUserMentions(base: JsonObject): UserMentions | undefined {
  return base["user_mentions"] as UserMentions | undefined;
}

function notionData(pageId: string, markdown: string, tree: NotionTree, mentions: UserMentions | undefined, emailMentions: EmailMentions = {}): JsonObject {
  const embeds: HtmlEmbed[] = [];
  const attachments: Attachment[] = [];
  const visit = (node: NotionTree) => {
    const source = object(node.block["properties"] ?? {})["source"];
    if (node.block["type"] === "embed" && source !== undefined && /^attachment:[a-f0-9-]{36}:[^/\\]+\.html?$/i.test(richTextText(source))) embeds.push({ source: richTextText(source), block_id: node.id, space_id: node.block["space_id"] as string });
    if (attachmentTypes.has(node.block["type"] as string) && source !== undefined) {
      const value = richTextText(source);
      if (!/^(attachment:|https:)/.test(value)) return;
      const title = richTextText(object(node.block["properties"] ?? {})["title"] ?? []);
      const name = title || (value.startsWith("attachment:") ? value.split(":").slice(2).join(":") : decodeURIComponent(new URL(value).pathname.split("/").at(-1)!)) || "attachment";
      attachments.push({ source: value, block_id: node.id, space_id: node.block["space_id"] as string, name });
    }
    node.children.forEach(visit);
  };
  visit(tree);
  const icon = object(tree.block["format"] ?? {})["page_icon"];
  return { ...(typeof icon === "string" && icon !== "" ? { icon } : {}), ...(attachments.length === 0 ? {} : { attachments }), ...(embeds.length === 0 ? {} : { html_embeds: embeds }), page_id: pageId, markdown, blocks: sidecarBlocksFromNotionTree(tree), ...(mentions === undefined ? {} : { user_mentions: mentions }), ...(Object.keys(emailMentions).length === 0 ? {} : { email_mentions: emailMentions }) };
}

function lineIndent(line: string): number {
  let columns = 0;
  for (const character of line.match(/^[ \t]*/)![0]) columns += character === "\t" ? 4 - columns % 4 : 1;
  return Math.floor(columns / 2);
}
function stripIndent(line: string): string { return line.replace(/^[ \t]+/, ""); }

function tableCellText(value: string): string {
  return value.trim().replace(/(^|[^\\])<br>/g, "$1\n").replace(/\\<br>/g, "<br>");
}

function tableCells(line: string): readonly string[] {
  const raw = line.replace(/^\||\|$/g, "");
  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index]!;
    if (character === "\\" && index + 1 < raw.length && ["\\", "|"].includes(raw[index + 1]!)) {
      current += raw[index + 1]!;
      index += 1;
    } else if (character === "|") {
      cells.push(tableCellText(current));
      current = "";
    } else {
      current += character;
    }
  }
  cells.push(tableCellText(current));
  return cells;
}

function isTableSeparator(row: readonly string[]): boolean {
  return row.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function markdownBlockStart(stripped: string): boolean {
  return /^(#{1,6})\s+|^[-*]\s+|^\d+\.\s+|^-\s+\[[ xX]\]\s+|^```|^---$|^!\[|^>|^\||^:::|^<iframe\s/.test(stripped);
}

function escapeBlockMarkdownLine(line: string): string {
  return markdownBlockStart(line) ? `\\${line}` : line;
}

function colonFenceBody(lines: readonly string[], index: number): Readonly<{ body: readonly string[]; index: number }> {
  const body: string[] = [];
  let depth = 0;
  while (true) {
    const stripped = stripIndent(lines[index]!);
    if (stripped === ":::") {
      if (depth === 0) return { body, index: index + 1 };
      depth -= 1;
    } else if (stripped.startsWith(":::") && !stripped.startsWith(":::checked ") && !stripped.startsWith(":::format ")) depth += 1;
    body.push(lines[index]!);
    index += 1;
  }
}

function listContinuation(lines: readonly string[], index: number, baseIndent: number, indent: number, firstLine: string): Readonly<{ content: string; index: number }> {
  const content = [firstLine];
  while (index < lines.length && lines[index]!.trim() !== "" && baseIndent + lineIndent(lines[index]!) > indent && !markdownBlockStart(stripIndent(lines[index]!))) {
    content.push(stripIndent(lines[index]!));
    index += 1;
  }
  return { content: content.join("\n"), index };
}

function parseLines(lines: readonly string[], baseIndent = 0): NotionBlock[] {
  const blocks: NotionBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.trim() === "") { index += 1; continue; }
    const indent = baseIndent + lineIndent(line);
    const stripped = stripIndent(line);
    const heading = /^(#{1,6})\s+(.+?)(?:\s+\{toggle\})?$/.exec(stripped);
    if (heading !== null) {
      if (heading[1]!.length > 3) throw new Error("lossless Markdown headings deeper than level 3 are not supported");
      const type = ["header", "sub_header", "sub_sub_header"][heading[1]!.length - 1]!;
      const properties: Record<string, JsonValue> = stripped.endsWith("{toggle}") ? { format: { toggleable: true } } : {};
      blocks.push({ type, content: heading[2]!.replace(/\s+\{toggle\}$/, ""), properties, rich_text: parseInline(heading[2]!.replace(/\s+\{toggle\}$/, "")), indent });
      index += 1;
      continue;
    }
    const list = /^([-*])\s+(.+)$/.exec(stripped);
    const numbered = /^\d+\.\s+(.+)$/.exec(stripped);
    const todo = /^-\s+\[([ xX])\]\s+(.+)$/.exec(stripped);
    if (todo !== null) {
      index += 1;
      const continued = listContinuation(lines, index, baseIndent, indent, todo[2]!);
      index = continued.index;
      blocks.push({ type: "to_do", content: continued.content, properties: { checked: todo[1]!.toLowerCase() === "x" }, rich_text: parseInline(continued.content), indent });
      continue;
    }
    if (list !== null) {
      index += 1;
      const continued = listContinuation(lines, index, baseIndent, indent, list[2]!);
      index = continued.index;
      blocks.push({ type: "bulleted_list", content: continued.content, properties: {}, rich_text: parseInline(continued.content), indent });
      continue;
    }
    if (numbered !== null) {
      index += 1;
      const continued = listContinuation(lines, index, baseIndent, indent, numbered[1]!);
      index = continued.index;
      blocks.push({ type: "numbered_list", content: continued.content, properties: {}, rich_text: parseInline(continued.content), indent });
      continue;
    }
    if (stripped === "---") {
      blocks.push({ type: "divider", content: "", properties: {}, rich_text: [], indent });
      index += 1;
      continue;
    }
    if (stripped.startsWith("<iframe ")) {
      const iframe = /^<iframe\s+(.+?)><\/iframe>$/.exec(stripped);
      if (iframe === null) throw new Error("HTML embeds require a single-line iframe with src, width and height attributes");
      const attributes: Record<string, string> = {};
      const rest = iframe[1]!.replace(/([\w-]+)=(?:"([^"]*)"|'([^']*)')/g, (_match, name: string, double: string | undefined, single: string) => {
        if (!["src", "width", "height"].includes(name) || attributes[name] !== undefined) throw new Error(`Unsupported iframe attribute: ${name}`);
        attributes[name] = unescapeHtml(double ?? single);
        return "";
      });
      if (rest.trim() !== "" || !attributes["src"]) throw new Error("HTML embeds require a src attribute");
      const format: Record<string, JsonValue> = {};
      for (const dimension of ["width", "height"]) {
        const value = attributes[dimension];
        if (value === undefined) continue;
        if (dimension === "width" && value === "100%") format["block_page_width"] = true;
        else if (/^[1-9]\d*$/.test(value)) format[`block_${dimension}`] = Number(value);
        else throw new Error(`Unsupported iframe ${dimension}: ${value}`);
      }
      blocks.push({ type: "embed", content: "", properties: { source: attributes["src"]!, format }, rich_text: [], indent });
      index += 1;
      continue;
    }
    const image = stripped.startsWith("![") ? markdownLink(stripped.slice(1)) : null;
    if (image !== null && image.length + 1 === stripped.length) {
      blocks.push({ type: "image", content: "", properties: { alt_text: unescapeInlineMarkdown(image.label), source: decodeURI(image.url) }, rich_text: [], indent });
      index += 1;
      continue;
    }
    const codeFence = /^(`{3,})(.*)$/.exec(stripped);
    if (codeFence !== null) {
      const fence = codeFence[1]!;
      let fenceIndent = 0;
      for (const character of line.match(/^[ \t]*/)![0]) fenceIndent += character === "\t" ? 4 - fenceIndent % 4 : 1;
      const language = codeFence[2]!.trim();
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !stripIndent(lines[index]!).startsWith(fence)) {
        const bodyLine = lines[index]!;
        let offset = 0;
        let columns = 0;
        while (columns < fenceIndent && (bodyLine[offset] === " " || bodyLine[offset] === "\t")) {
          columns += bodyLine[offset] === "\t" ? 4 - columns % 4 : 1;
          offset += 1;
        }
        body.push(" ".repeat(Math.max(0, columns - fenceIndent)) + bodyLine.slice(offset));
        index += 1;
      }
      index += 1;
      blocks.push({ type: "code", content: body.join("\n"), properties: { language: language === "" ? "Plain Text" : language }, rich_text: [], indent });
      continue;
    }
    if (stripped.startsWith("> ")) {
      const content = [stripped.slice(2)];
      index += 1;
      while (index < lines.length && lines[index]!.trim() !== "" && baseIndent + lineIndent(lines[index]!) === indent && stripIndent(lines[index]!).startsWith("> ")) {
        content.push(stripIndent(lines[index]!).slice(2));
        index += 1;
      }
      blocks.push({ type: "quote", content: content.join("\n"), properties: {}, rich_text: parseInline(content.join("\n")), indent });
      continue;
    }
    if (stripped.startsWith("|")) {
      const tableLines: string[] = [];
      while (index < lines.length && stripIndent(lines[index]!).startsWith("|")) {
        tableLines.push(stripIndent(lines[index]!));
        index += 1;
      }
      const rows = tableLines.map((row) => tableCells(row)).filter((row) => !isTableSeparator(row));
      const columnIds = rows[0]!.map((_, column) => `column_${column}`);
      blocks.push({ type: "table", content: "", properties: { column_ids: columnIds, has_header: true, has_row_header: false }, rich_text: [], indent });
      for (const row of rows) blocks.push({ type: "table_row", content: "", properties: { cells: Object.fromEntries(columnIds.map((column, columnIndex) => [column, parseInline(row[columnIndex] ?? "")])) }, rich_text: [], indent: indent + 1 });
      continue;
    }
    if (stripped === ":::to-do") {
      index += 1;
      const checked = /^:::checked (true|false)$/.exec(stripIndent(lines[index]!))!;
      blocks.push({ type: "to_do", content: "", properties: { checked: checked[1] === "true" }, rich_text: [], indent });
      index += 1;
      const fenced = colonFenceBody(lines, index);
      index = fenced.index;
      blocks.push(...parseLines(fenced.body, baseIndent));
      continue;
    }
    if (stripped === ":::callout" || stripped === ":::toggle") {
      const type = stripped.slice(3);
      index += 1;
      const title = stripIndent(lines[index]!);
      blocks.push({ type, content: title, properties: {}, rich_text: parseInline(title), indent });
      index += 1;
      const fenced = colonFenceBody(lines, index);
      index = fenced.index;
      blocks.push(...parseLines(fenced.body, baseIndent));
      continue;
    }
    if (stripped === ":::equation") {
      index += 1;
      const fenced = colonFenceBody(lines, index);
      index = fenced.index;
      const content = fenced.body.map((bodyLine) => stripIndent(bodyLine)).join("\n");
      blocks.push({ type: "equation", content, properties: {}, rich_text: parseInline(content), indent });
      continue;
    }
    if (stripped === ":::text") {
      index += 1;
      const fenced = colonFenceBody(lines, index);
      index = fenced.index;
      const content = fenced.body.map((bodyLine) => stripIndent(bodyLine)).join("\n");
      blocks.push({ type: "text", content, properties: {}, rich_text: parseInline(content), indent });
      continue;
    }
    if (stripped === ":::page") {
      index += 1;
      const title = stripIndent(lines[index]!);
      blocks.push({ type: "page", content: title, properties: {}, rich_text: parseInline(title), indent });
      index += 1;
      const fenced = colonFenceBody(lines, index);
      index = fenced.index;
      blocks.push(...parseLines(fenced.body, baseIndent));
      continue;
    }
    if (stripped === ":::columns" || stripped === ":::synced") {
      const type = stripped === ":::columns" ? "column_list" : "transclusion_container";
      index += 1;
      blocks.push({ type, content: "", properties: {}, rich_text: [], indent });
      const fenced = colonFenceBody(lines, index);
      index = fenced.index;
      blocks.push(...parseLines(fenced.body, baseIndent));
      continue;
    }
    if (stripped === ":::column") {
      index += 1;
      const properties: Record<string, JsonValue> = {};
      if (index < lines.length && lineIndent(lines[index]!) === lineIndent(line) && /^-?\d+(?:\.\d+)?$/.test(stripIndent(lines[index]!))) {
        properties["format"] = { column_ratio: Number(stripIndent(lines[index]!)) };
        index += 1;
      }
      blocks.push({ type: "column", content: "", properties, rich_text: [], indent });
      const fenced = colonFenceBody(lines, index);
      index = fenced.index;
      blocks.push(...parseLines(fenced.body, baseIndent));
      continue;
    }
    if (stripped === ":::notion-format") {
      index += 1;
      const fenced = colonFenceBody(lines, index);
      index = fenced.index;
      blocks.push(...parseLines(fenced.body.slice(1), baseIndent));
      continue;
    }
    if (stripped === ":::notion-opaque") {
      index += 1;
      const fenced = colonFenceBody(lines, index);
      index = fenced.index;
      const body = fenced.body.map((bodyLine) => stripIndent(bodyLine));
      if (markdownLink(body[0] ?? "") !== null) body.shift();
      const snapshot = JSON.parse(body.join("\n")) as JsonObject;
      blocks.push({ type: snapshot["type"] as string, content: "", properties: { notion_opaque: snapshot }, rich_text: [], indent });
      continue;
    }
    const paragraph: string[] = [stripped];
    index += 1;
    while (index < lines.length && lines[index]!.trim() !== "" && !markdownBlockStart(stripIndent(lines[index]!))) {
      paragraph.push(stripIndent(lines[index]!));
      index += 1;
    }
    const content = paragraph.join("\n");
    blocks.push({ type: "text", content, properties: {}, rich_text: parseInline(content), indent });
  }
  return blocks;
}

export function parseNotionMarkdown(markdown: string): readonly NotionBlock[] {
  return parseLines(markdown.replace(/^\ufeff/, "").split("\n"));
}

function tableRowCells(block: NotionBlock, columnOrder?: readonly string[]): JsonObject {
  const cells = object(block.properties["cells"]!);
  if (columnOrder === undefined) return cells;
  const localColumns = Object.keys(cells);
  return Object.fromEntries(columnOrder.map((column, index) => [column, cells[localColumns[index]!]!]));
}

function tableColumnOrder(remote: JsonObject | undefined, local: NotionBlock): readonly string[] {
  const localColumns = local.properties["column_ids"] as readonly string[];
  if (remote === undefined || remote["type"] !== "table") return localColumns;
  const remoteColumns = object(remote["format"]!)["table_block_column_order"] as readonly string[];
  const used = new Set<string>();
  return localColumns.map((column, index) => {
    const value = index < remoteColumns.length ? remoteColumns[index]! : used.has(column) ? `column_${index}_${randomUUID().replaceAll("-", "")}` : column;
    used.add(value);
    return value;
  });
}

function parserBlockToNotionBlock(block: NotionBlock, id: string, parentId: string, parentTable: string, spaceId: string, userId: string, currentTime: number, columnOrder?: readonly string[]): JsonObject {
  const base: Record<string, JsonValue> = { id, type: block.type, space_id: spaceId, parent_id: parentId, parent_table: parentTable, alive: true, created_time: currentTime, created_by_table: "notion_user", created_by_id: userId, last_edited_time: currentTime, last_edited_by_table: "notion_user", last_edited_by_id: userId };
  if (block.properties["notion_opaque"] !== undefined) return { ...object(block.properties["notion_opaque"]!), ...base };
  if (block.type === "divider") return base;
  if (block.type === "toggle") return { ...base, type: "text", properties: { title: block.rich_text }, format: { toggleable: true } };
  if (block.type === "code") return { ...base, properties: { title: [[block.content]], language: [[block.properties["language"]!]] }, ...(block.properties["language"] === "mermaid" ? { format: { code_preview_format: "preview" } } : {}) };
  if (block.type === "to_do") return { ...base, properties: { title: block.rich_text, checked: [[block.properties["checked"] === true ? "Yes" : "No"]] } };
  if (block.type === "embed") {
    const source = block.properties["source"] as string;
    return { ...base, properties: { source: [[source]] }, format: block.properties["format"]!, ...(source.startsWith("attachment:") ? { file_ids: [source.split(":")[1]!] } : {}) };
  }
  if (block.type === "image") return { ...base, properties: { source: [[block.properties["source"]!]], alt_text: [[block.properties["alt_text"]!]], ...(block.properties["caption"] === undefined ? {} : { caption: block.properties["caption"]! }) } };
  if (block.type === "table") return { ...base, properties: {}, format: { table_block_column_order: columnOrder ?? block.properties["column_ids"]!, table_block_column_header: block.properties["has_header"]!, table_block_row_header: block.properties["has_row_header"]! } };
  if (block.type === "table_row") return { ...base, properties: tableRowCells(block, columnOrder) };
  if (block.type === "column_list" || block.type === "transclusion_container") return { ...base, properties: {} };
  if (block.type === "column") return { ...base, properties: {}, ...(block.properties["format"] === undefined ? {} : { format: block.properties["format"]! }) };
  if (block.type === "callout") return { ...base, properties: { title: block.rich_text }, ...(block.properties["format"] === undefined ? {} : { format: block.properties["format"]! }) };
  if (["header", "sub_header", "sub_sub_header"].includes(block.type)) return { ...base, properties: { title: block.rich_text }, ...(block.properties["format"] === undefined ? {} : { format: block.properties["format"]! }) };
  return { ...base, properties: { title: block.rich_text } };
}

export function buildNotionCreateOperations(blocks: readonly NotionBlock[], pageId: string, spaceId: string, userId: string, currentTime: number, createId: () => string = () => randomUUID(), initialTableColumnOrder?: readonly string[]): Readonly<{ operations: readonly NotionOperation[]; topLevelIds: readonly string[] }> {
  const operations: NotionOperation[] = [];
  const topLevelIds: string[] = [];
  const lastAtIndent = new Map<number, string>();
  const lastChildByParent = new Map<string, string>();
  let lastTableId: string | null = null;
  let tableColumnOrder: readonly string[] | undefined = initialTableColumnOrder;
  for (const block of blocks) {
    const blockId = formatBlockId(createId().replaceAll("-", ""));
    let parentId = pageId;
    if (block.type === "table_row") parentId = lastTableId ?? pageId;
    else if (block.indent > 0) {
      const parentIndent = Math.max(...[...lastAtIndent.keys()].filter((indent) => indent < block.indent));
      const parent = lastAtIndent.get(parentIndent);
      if (parent === undefined) throw new Error(`Indented Notion Markdown block has no parent at indent ${block.indent - 1}`);
      parentId = parent;
    }
    if (parentId === pageId) topLevelIds.push(blockId);
    const parentTable = "block";
    operations.push({ pointer: pointer(blockId, spaceId), path: [], command: "set", args: parserBlockToNotionBlock(block, blockId, parentId, parentTable, spaceId, userId, currentTime, block.type === "table_row" ? tableColumnOrder : undefined) });
    const after = lastChildByParent.get(parentId);
    operations.push({ pointer: pointer(parentId, spaceId), path: ["content"], command: after === undefined ? "listBefore" : "listAfter", args: after === undefined ? { id: blockId } : { id: blockId, after } });
    lastChildByParent.set(parentId, blockId);
    for (const indent of lastAtIndent.keys()) if (indent >= block.indent) lastAtIndent.delete(indent);
    if (["bulleted_list", "numbered_list", "to_do", "quote", "callout", "toggle", "header", "sub_header", "sub_sub_header", "table", "page", "column_list", "column", "transclusion_container"].includes(block.type)) lastAtIndent.set(block.indent, blockId);
    if (block.type === "table") {
      lastTableId = blockId;
      tableColumnOrder = block.properties["column_ids"] as readonly string[];
    }
  }
  if (operations.length > 0) operations.push({ pointer: pointer(pageId, spaceId), path: ["last_edited_time"], command: "set", args: currentTime });
  return { operations, topLevelIds };
}

function embedDimensions(format: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(format).filter(([key, value]) => ["block_width", "block_height"].includes(key) || key === "block_page_width" && value === true));
}

function canonicalBlock(value: JsonObject, columnOrder?: readonly string[]): JsonObject {
  const type = value["type"] as string;
  if (type === "text" && object(value["format"] ?? {})["toggleable"] === true) return { type: "toggle", title: normalizeRichText(object(value["properties"]!)["title"]!) };
  if (type === "code") return { type, title: normalizeRichText(object(value["properties"]!)["title"]!), language: object(value["properties"]!)["language"]! };
  if (type === "to_do") return { type, title: normalizeRichText(object(value["properties"]!)["title"]!), checked: object(value["properties"]!)["checked"] ?? [["No"]] };
  if (type === "table") return { type, column_count: (object(value["format"]!)["table_block_column_order"] as JsonValue[]).length };
  if (type === "table_row") return { type, cells: columnOrder!.map((column) => normalizeRichText(object(value["properties"]!)[column] ?? [])) };
  if (type === "embed") return { type, source: object(value["properties"] ?? {})["source"] ?? null, format: embedDimensions(object(value["format"] ?? {})) };
  if (type === "image") return { type, source: object(value["properties"]!)["source"]!, alt_text: object(value["properties"]!)["alt_text"] ?? [[""]], caption: object(value["properties"]!)["caption"] ?? null };
  if (["divider", "column_list", "transclusion_container"].includes(type)) return { type };
  if (type === "column") return { type, column_ratio: object(value["format"] ?? {})["column_ratio"] ?? null };
  if (["header", "sub_header", "sub_sub_header"].includes(type)) return { type, title: normalizeRichText(object(value["properties"] ?? { title: [] })["title"] ?? []), toggleable: object(value["format"] ?? {})["toggleable"] === true };
  return { type, title: normalizeRichText(object(value["properties"] ?? { title: [] })["title"] ?? []) };
}

function canonicalParserBlock(block: NotionBlock, columnOrder?: readonly string[]): JsonObject {
  if (block.properties["notion_opaque"] !== undefined) return canonicalBlock(object(block.properties["notion_opaque"]!), columnOrder);
  if (block.type === "header" || block.type === "sub_header" || block.type === "sub_sub_header") return { type: block.type, title: normalizeRichText(block.rich_text), toggleable: object(block.properties["format"] ?? {})["toggleable"] === true };
  if (block.type === "text" || block.type === "bulleted_list" || block.type === "numbered_list" || block.type === "quote" || block.type === "callout" || block.type === "toggle") return { type: block.type, title: normalizeRichText(block.rich_text) };
  if (block.type === "code") return { type: "code", title: normalizeRichText([[block.content]]), language: [[block.properties["language"]!]] };
  if (block.type === "to_do") return { type: "to_do", title: normalizeRichText(block.rich_text), checked: [[block.properties["checked"] === true ? "Yes" : "No"]] };
  if (block.type === "table") return { type: "table", column_count: (block.properties["column_ids"] as JsonValue[]).length };
  if (block.type === "table_row") {
    const cells = tableRowCells(block, columnOrder);
    return { type: "table_row", cells: columnOrder!.map((column) => normalizeRichText(cells[column] ?? [])) };
  }
  if (block.type === "embed") return { type: "embed", source: [[block.properties["source"]!]], format: block.properties["format"]! };
  if (block.type === "image") return { type: "image", source: [[block.properties["source"]!]], alt_text: [[block.properties["alt_text"]!]], caption: block.properties["caption"] ?? null };
  if (block.type === "page" || block.type === "equation") return { type: block.type, title: normalizeRichText(block.rich_text) };
  if (block.type === "column") return { type: "column", column_ratio: object(block.properties["format"] ?? {})["column_ratio"] ?? null };
  if (block.type === "column_list" || block.type === "transclusion_container") return { type: block.type };
  return { type: block.type };
}

export function notionBlockContentHash(block: NotionBlock | JsonObject, columnOrder?: readonly string[]): string {
  return hash("rich_text" in block ? canonicalParserBlock(block as NotionBlock, columnOrder) : canonicalBlock(block as JsonObject, columnOrder));
}

export function sidecarBlocksFromNotionTree(tree: NotionTree): readonly NotionSidecarBlock[] {
  const blocks: NotionSidecarBlock[] = [];
  const walk = (node: NotionTree, path: readonly number[], columnOrder?: readonly string[]) => {
    const type = node.block["type"] as string;
    const nextColumnOrder = type === "table" ? object(node.block["format"]!)["table_block_column_order"] as readonly string[] : columnOrder;
    blocks.push({ id: node.id, path, type, hash: notionBlockContentHash(node.block, columnOrder), snapshot: canonicalBlock(node.block, columnOrder) });
    node.children.forEach((child, index) => walk(child, [...path, index], nextColumnOrder));
  };
  walk(tree, []);
  return blocks;
}

type LocalNotionNode = { block: NotionBlock; children: LocalNotionNode[] };

function localTree(blocks: readonly NotionBlock[]): LocalNotionNode[] {
  const roots: LocalNotionNode[] = [];
  const stack: Array<{ indent: number; children: LocalNotionNode[] }> = [{ indent: -1, children: roots }];
  for (const block of blocks) {
    const node: LocalNotionNode = { block, children: [] };
    while (stack[stack.length - 1]!.indent >= block.indent) stack.pop();
    stack[stack.length - 1]!.children.push(node);
    if (["bulleted_list", "numbered_list", "to_do", "quote", "callout", "toggle", "header", "sub_header", "sub_sub_header", "table", "page", "column_list", "column", "transclusion_container"].includes(block.type)) stack.push({ indent: block.indent, children: node.children });
  }
  return roots;
}

function outputNode(node: LocalNotionNode, remoteNode: NotionTree | undefined, parentId: string, remote: Readonly<{ spaceId: string; userId: string }>, currentTime: number, columnOrder?: readonly string[]): NotionTree {
  const id = remoteNode?.id ?? formatBlockId(randomUUID().replaceAll("-", ""));
  const block = parserBlockToNotionBlock(node.block, id, parentId, "block", remote.spaceId, remote.userId, currentTime, node.block.type === "table" ? tableColumnOrder(remoteNode?.block, node.block) : node.block.type === "table_row" ? columnOrder : undefined);
  const nextColumnOrder = block["type"] === "table" ? object(block["format"]!)["table_block_column_order"] as readonly string[] : columnOrder;
  return { id, block, children: node.children.map((child, index) => outputNode(child, remoteNode?.children[index], id, remote, currentTime, nextColumnOrder)) };
}

function emitUpdates(remote: JsonObject, local: NotionBlock, blockId: string, spaceId: string, columnOrder?: readonly string[]): NotionOperation[] {
  const operations: NotionOperation[] = [];
  const remoteType = remote["type"] === "text" && object(remote["format"] ?? {})["toggleable"] === true ? "toggle" : remote["type"] as string;
  const localType = local.type === "toggle" ? "text" : local.type;
  const typeChanged = remoteType !== local.type;
  if (typeChanged) operations.push({ pointer: pointer(blockId, spaceId), path: ["type"], command: "set", args: localType });
  const effectiveColumnOrder = local.type === "table" ? tableColumnOrder(remote, local) : columnOrder;
  const args = parserBlockToNotionBlock(local, blockId, remote["parent_id"] as string ?? "", "block", spaceId, "", 0, local.type === "table" || local.type === "table_row" ? effectiveColumnOrder : undefined);
  const remoteProperties = object(remote["properties"] ?? {});
  const nextProperties = object(args["properties"] ?? {});
  if (typeChanged) {
    if (compact(remoteProperties) !== compact(nextProperties)) operations.push({ pointer: pointer(blockId, spaceId), path: ["properties"], command: "updateBlockPropertyValue", args: { primitiveOp: { command: "set", args: nextProperties } } });
  } else {
    for (const key of Object.keys(nextProperties)) if (compact(remoteProperties[key] ?? null) !== compact(nextProperties[key]!)) operations.push({ pointer: pointer(blockId, spaceId), path: ["properties", key], command: "updateBlockPropertyValue", args: { primitiveOp: { command: "set", args: nextProperties[key]! } } });
  }
  if (local.type === "embed" && compact(remote["file_ids"] ?? []) !== compact(args["file_ids"] ?? [])) operations.push({ pointer: pointer(blockId, spaceId), path: ["file_ids"], command: "set", args: [...new Set([...(remote["file_ids"] as string[] | undefined ?? []), ...(args["file_ids"] as string[] | undefined ?? [])])] });
  const nextFormat = local.type === "code" && local.properties["language"] === "mermaid" && !typeChanged ? { ...object(args["format"]!), ...object(remote["format"] ?? {}) } : local.type === "embed" ? { ...Object.fromEntries(Object.entries(object(remote["format"] ?? {})).filter(([key]) => !["block_width", "block_height", "block_page_width"].includes(key))), ...object(args["format"] ?? {}) } : object(args["format"] ?? {});
  if ((typeChanged || args["format"] !== undefined || remote["format"] !== undefined) && compact(remote["format"] ?? {}) !== compact(nextFormat)) operations.push({ pointer: pointer(blockId, spaceId), path: ["format"], command: "set", args: nextFormat });
  return operations;
}

function flattenLocalSubtree(node: LocalNotionNode): readonly NotionBlock[] {
  const blocks: NotionBlock[] = [];
  const walk = (value: LocalNotionNode, indent: number) => {
    blocks.push({ ...value.block, indent });
    for (const child of value.children) walk(child, indent + 1);
  };
  walk(node, 0);
  return blocks;
}

function buildNotionCreateSubtreeOperations(node: LocalNotionNode, parentId: string, ambient: Readonly<{ spaceId: string; userId: string; currentTime: number }>, columnOrder?: readonly string[]): Readonly<{ operations: readonly NotionOperation[]; topLevelIds: readonly string[] }> {
  return buildNotionCreateOperations(flattenLocalSubtree(node), parentId, ambient.spaceId, ambient.userId, ambient.currentTime, undefined, columnOrder);
}

function positionRootCreateOperations(operations: readonly NotionOperation[], parentId: string, spaceId: string, previousId: string | undefined): readonly NotionOperation[] {
  return operations.map((operation) => {
    if (operation.pointer["id"] === parentId && operation.pointer["spaceId"] === spaceId && operation.path.length === 1 && operation.path[0] === "content") return { ...operation, command: previousId === undefined ? "listBefore" : "listAfter", args: previousId === undefined ? { id: object(operation.args)["id"]! } : { id: object(operation.args)["id"]!, after: previousId } };
    return operation;
  });
}

function localSubtreeSize(node: LocalNotionNode): number {
  return 1 + node.children.reduce((total, child) => total + localSubtreeSize(child), 0);
}

function remoteSubtreeSize(node: NotionTree): number {
  return 1 + node.children.reduce((total, child) => total + remoteSubtreeSize(child), 0);
}

function deleteRemoteSubtreeOperations(node: NotionTree, parentId: string, spaceId: string): readonly NotionOperation[] {
  return [
    ...node.children.flatMap((child) => deleteRemoteSubtreeOperations(child, node.id, spaceId)),
    { pointer: pointer(node.id, spaceId), path: ["alive"], command: "set", args: false },
    { pointer: pointer(parentId, spaceId), path: ["content"], command: "listRemove", args: { id: node.id } },
  ];
}

function commonSubsequence(remote: readonly string[], local: readonly string[]): ReadonlyArray<readonly [number, number]> {
  const lengths = Array.from({ length: remote.length + 1 }, () => new Uint32Array(local.length + 1));
  for (let remoteIndex = remote.length - 1; remoteIndex >= 0; remoteIndex--) {
    for (let localIndex = local.length - 1; localIndex >= 0; localIndex--) lengths[remoteIndex]![localIndex] = remote[remoteIndex] === local[localIndex] ? lengths[remoteIndex + 1]![localIndex + 1]! + 1 : Math.max(lengths[remoteIndex + 1]![localIndex]!, lengths[remoteIndex]![localIndex + 1]!);
  }
  const pairs: Array<readonly [number, number]> = [];
  let remoteIndex = 0;
  let localIndex = 0;
  while (remoteIndex < remote.length && localIndex < local.length) {
    if (remote[remoteIndex] === local[localIndex]) pairs.push([remoteIndex++, localIndex++]);
    else if (lengths[remoteIndex + 1]![localIndex]! > lengths[remoteIndex]![localIndex + 1]!) remoteIndex += 1;
    else localIndex += 1;
  }
  return pairs;
}

function diffNotionChildLists(remoteParent: NotionTree, localChildren: readonly LocalNotionNode[], ambient: Readonly<{ spaceId: string; userId: string; currentTime: number }>, summary: { inserted: number; updated: number; deleted: number; moved: number }, columnOrder?: readonly string[], localParent?: NotionBlock): NotionOperation[] {
  const operations: NotionOperation[] = [];
  const remoteChildren = remoteParent.children;
  const nextColumnOrder = localParent?.type === "table" ? tableColumnOrder(remoteParent.block, localParent) : columnOrder;
  // Alignment keys, strictest first: same content, same type, then any two blocks Notion can convert in place.
  const remoteKeys = remoteChildren.map((child) => [notionBlockContentHash(child.block, nextColumnOrder), child.block["type"] as string, child.block["type"] === "table" ? "remote table" : ""]);
  const localKeys = localChildren.map((child) => [notionBlockContentHash(child.block, nextColumnOrder), child.block.type === "toggle" ? "text" : child.block.type, child.block.type === "table" ? "local table" : ""]);
  const remoteByLocal = new Map<number, number>();
  const align = (remotes: readonly number[], locals: readonly number[], level: number): void => {
    if (level === 3) return;
    const pairs = commonSubsequence(remotes.map((index) => remoteKeys[index]![level]!), locals.map((index) => localKeys[index]![level]!));
    let remoteStart = 0;
    let localStart = 0;
    for (const [remoteEnd, localEnd] of [...pairs, [remotes.length, locals.length] as const]) {
      align(remotes.slice(remoteStart, remoteEnd), locals.slice(localStart, localEnd), level + 1);
      if (remoteEnd < remotes.length) remoteByLocal.set(locals[localEnd]!, remotes[remoteEnd]!);
      remoteStart = remoteEnd + 1;
      localStart = localEnd + 1;
    }
  };
  align(remoteChildren.map((_, index) => index), localChildren.map((_, index) => index), 0);
  const kept = new Set(remoteByLocal.values());
  let previousId: string | undefined;
  for (const [localIndex, localNode] of localChildren.entries()) {
    let remoteIndex = remoteByLocal.get(localIndex);
    if (remoteIndex === undefined) {
      remoteIndex = remoteKeys.findIndex((keys, index) => !kept.has(index) && keys[0] === localKeys[localIndex]![0]);
      if (remoteIndex === -1) {
        const built = buildNotionCreateSubtreeOperations(localNode, remoteParent.id, ambient, nextColumnOrder);
        operations.push(...positionRootCreateOperations(built.operations, remoteParent.id, ambient.spaceId, previousId));
        summary.inserted += localSubtreeSize(localNode);
        previousId = built.topLevelIds[0]!;
        continue;
      }
      kept.add(remoteIndex);
      const moved = remoteChildren[remoteIndex]!;
      operations.push({ pointer: pointer(remoteParent.id, ambient.spaceId), path: ["content"], command: previousId === undefined ? "listBefore" : "listAfter", args: previousId === undefined ? { id: moved.id } : { id: moved.id, after: previousId } });
      summary.moved += 1;
    }
    const remoteNode = remoteChildren[remoteIndex]!;
    const updates = remoteKeys[remoteIndex]![0] === localKeys[localIndex]![0] ? [] : emitUpdates(remoteNode.block, localNode.block, remoteNode.id, ambient.spaceId, nextColumnOrder);
    if (updates.length > 0) summary.updated += 1;
    operations.push(...updates, ...diffNotionChildLists(remoteNode, localNode.children, ambient, summary, nextColumnOrder, localNode.block));
    previousId = remoteNode.id;
  }
  for (const [remoteIndex, child] of remoteChildren.entries()) {
    if (kept.has(remoteIndex)) continue;
    operations.push(...deleteRemoteSubtreeOperations(child, remoteParent.id, ambient.spaceId));
    summary.deleted += remoteSubtreeSize(child);
  }
  return operations;
}

export function diffNotionBlockTrees(remoteTree: NotionTree, localBlocks: readonly NotionBlock[], _sidecarBlocks: readonly NotionSidecarBlock[], ambient: Readonly<{ spaceId: string; userId: string; currentTime: number }>): Readonly<{ operations: readonly NotionOperation[]; summary: NotionDiffSummary }> {
  const summary = { inserted: 0, updated: 0, deleted: 0, moved: 0 };
  const locals = localTree(localBlocks);
  const operations = diffNotionChildLists(remoteTree, locals, ambient, summary);
  if (operations.length > 0 && !operations.some((operation) => operation.path.length === 1 && operation.path[0] === "last_edited_time")) operations.push({ pointer: pointer(remoteTree.id, ambient.spaceId), path: ["last_edited_time"], command: "set", args: ambient.currentTime });
  return { operations, summary };
}

function renderNode(tree: NotionTree, indent: number, parentType = "", download = false): string[] {
  const prefix = "  ".repeat(indent);
  const type = tree.block["type"] === "text" && object(tree.block["format"] ?? {})["toggleable"] === true ? "toggle" : tree.block["type"] as string;
  const children = () => tree.children.flatMap((child) => renderNode(child, indent + 1, type, download));
  const properties = object(tree.block["properties"] ?? {});
  const title = properties["title"] === undefined ? "" : renderRichText(properties["title"]!);
  const format = object(tree.block["format"] ?? {});
  if (["header", "sub_header", "sub_sub_header"].includes(type)) {
    const marker = type === "header" ? "#" : type === "sub_header" ? "##" : "###";
    return [`${prefix}${marker} ${title}${format["toggleable"] === true ? " {toggle}" : ""}`, ...children()];
  }
  if (type === "bulleted_list") {
    const lines = title.split("\n");
    return [`${prefix}- ${lines[0]}`, ...lines.slice(1).map((line) => `${prefix}  ${escapeBlockMarkdownLine(line)}`), ...children()];
  }
  if (type === "numbered_list") {
    const lines = title.split("\n");
    return [`${prefix}1. ${lines[0]}`, ...lines.slice(1).map((line) => `${prefix}   ${escapeBlockMarkdownLine(line)}`), ...children()];
  }
  if (type === "to_do") {
    const checked = richTextText(properties["checked"] ?? [["No"]]) === "Yes";
    if (title === "") return [`${prefix}:::to-do`, `${prefix}:::checked ${JSON.stringify(checked)}`, prefix, ...children(), `${prefix}:::`];
    const lines = title.split("\n");
    return [`${prefix}- [${checked ? "x" : " "}] ${lines[0]}`, ...lines.slice(1).map((line) => `${prefix}  ${escapeBlockMarkdownLine(line)}`), ...children()];
  }
  if (type === "quote") return [...title.split("\n").map((line) => `${prefix}> ${escapeBlockMarkdownLine(line)}`), ...children()];
  if (type === "divider") return [`${prefix}---`];
  if (type === "code") {
    const code = richTextText(properties["title"]!);
    const longest = Math.max(0, ...[...code.matchAll(/`+/g)].map((match) => match[0].length));
    const fence = "`".repeat(Math.max(3, longest + 1));
    const language = richTextText(properties["language"]!).replace("Plain Text", "");
    return [`${prefix}${fence}${language}`, ...code.split("\n").map((line) => `${prefix}${line}`), `${prefix}${fence}`];
  }
  if (type === "embed" && properties["source"] !== undefined && /^attachment:[a-f0-9-]{36}:[^/\\]+\.html?$/i.test(richTextText(properties["source"]!))) {
    const width = format["block_page_width"] === true ? "100%" : format["block_width"];
    return [`${prefix}<iframe src="${escapeHtml(richTextText(properties["source"]!))}"${width === undefined ? "" : ` width="${width}"`}${format["block_height"] === undefined ? "" : ` height="${format["block_height"]}"`}></iframe>`];
  }
  if (type === "image") return [`${prefix}![${escapeInlineMarkdown(richTextText(properties["alt_text"] ?? []))}](${encodeURI(richTextText(properties["source"]!))})`];
  if (type === "equation") return [`${prefix}:::equation`, ...title.split("\n").map((line) => `${prefix}${line}`), `${prefix}:::`];
  if (type === "page") return [`${prefix}:::page`, `${prefix}${title}`, ...children(), `${prefix}:::`];
  if (type === "column_list") return [`${prefix}:::columns`, ...children(), `${prefix}:::`];
  if (type === "column") return [`${prefix}:::column`, ...(format["column_ratio"] === undefined ? [] : [`${prefix}${format["column_ratio"] as number}`]), ...children(), `${prefix}:::`];
  if (type === "transclusion_container") return [`${prefix}:::synced`, ...children(), `${prefix}:::`];
  if (type === "callout" || type === "toggle") return [`${prefix}:::${type}`, `${prefix}${title}`, ...children(), `${prefix}:::`];
  if (type === "table") {
    const columns = object(tree.block["format"]!)["table_block_column_order"] as string[];
    const rows = tree.children.map((child) => columns.map((column) => renderRichText(object(child.block["properties"] ?? {})[column] ?? []).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/<br>/g, "\\<br>").replace(/\n/g, "<br>")));
    return rows.flatMap((row, index) => index === 0 ? [`${prefix}| ${row.join(" | ")} |`, `${prefix}| ${columns.map(() => "---").join(" | ")} |`] : [`${prefix}| ${row.join(" | ")} |`]);
  }
  if (type !== "text") {
    const attachment = attachmentTypes.has(type) && properties["source"] !== undefined
      ? [`${prefix}[${escapeInlineMarkdown(richTextText(properties["title"] ?? [[type]]))}](${encodeURI(richTextText(properties["source"]!))})`] : [];
    const opaque = [`${prefix}:::notion-opaque`, ...attachment, ...stableJsonPretty(tree.block).split("\n").map((line) => `${prefix}${line}`), `${prefix}:::`];
    if (tree.block["format"] !== undefined) return [`${prefix}:::notion-format`, `${prefix}:::format ${compact(tree.block["format"]!)}`, ...opaque, `${prefix}:::`];
    return opaque;
  }
  const nested = download ? children() : [];
  if (title === "") return [`${prefix}:::text`, `${prefix}:::`, ...nested];
  if (["bulleted_list", "numbered_list", "to_do"].includes(parentType)) return [`${prefix}:::text`, ...title.split("\n").map((line) => `${prefix}${line}`), `${prefix}:::`, ...nested];
  return [...title.split("\n").map((line) => `${prefix}${escapeBlockMarkdownLine(line)}`), ...nested];
}

export function renderNotionTreeToMarkdown(tree: NotionTree, mentions?: UserMentions, emailMentions: EmailMentions = {}, download = false): string {
  const title = renderRichText(object(tree.block["properties"]!)["title"]!);
  const compactTypes = new Set(["bulleted_list", "numbered_list", "to_do"]);
  const body = tree.children.flatMap((child, index) => [
    ...(index === 0 || (tree.children[index - 1]!.block["type"] === child.block["type"] && compactTypes.has(child.block["type"] as string)) ? [] : [""]),
    ...renderNode(child, 0, "", download),
  ]);
  let markdown = [`# ${title}`, ...body.length === 0 ? [] : ["", ...body]].join("\n").trim();
  for (const [id, link] of Object.entries(emailMentions)) markdown = markdown.replace(new RegExp(`<span data-notion-mention="u" data-notion-id="${escapeRegExp(escapeHtml(id))}">.*?</span>`, "g"), () => link);
  return mentions === undefined ? markdown : renderUserMentions(markdown, mentions);
}

async function notionPost(runtime: RuntimeCapabilities, path: string, cookie: string, body: JsonObject, headers: HeadersInit): Promise<JsonObject> {
  const url = `https://www.notion.so/api/v3/${path}`;
  const init = { method: "POST", headers: { cookie, "content-type": "application/json", "notion-client-version": "23.13.0.4595", "user-agent": "Mozilla/5.0", ...headers }, body: JSON.stringify(body) };
  const read = ["getActivityLog", "getRecordValues", "getSpaces", "getVisibleUsers", "search", "syncRecordValues"].includes(path);
  for (let attempt = 0; ; attempt++) {
    const response = await runtime.http.request(url, init);
    if (response.ok) return await response.json() as JsonObject;
    const delay = response.headers.get("retry-after");
    if (response.status !== 429 || !read || attempt === 3 || delay === null || !/^\d+$/.test(delay) || Number(delay) > 120) throw new Error(`POST ${path} failed: ${response.status} ${await response.text()}`);
    await response.body?.cancel();
    await new Promise<void>((resolve) => setTimeout(resolve, Number(delay) * 1000));
  }
}

async function findNotionUsers(runtime: RuntimeCapabilities, query: string, cookie: string, spaceId: string, headers: HeadersInit): Promise<readonly JsonObject[]> {
  query = query.trim();
  if (query === "") throw new Error("Notion user lookup requires an email or name");
  const response = await notionPost(runtime, "getVisibleUsers", cookie, { spaceId }, headers);
  const users = response["users"] as readonly JsonObject[];
  if (/^[^@\s]+@[^@\s]+$/.test(query)) return users.filter((user) => (user["aliases"] as readonly string[] | undefined)?.some((email) => email.toLowerCase() === query.toLowerCase()));
  if (users.length === 0) return [];
  const records = await notionPost(runtime, "getRecordValues", cookie, { requests: users.map((user) => ({ table: "notion_user", id: user["userId"]! })) }, headers);
  const results = records["results"] as readonly JsonObject[];
  return users.flatMap((user, index) => {
    const profile = results[index]?.["value"] as JsonObject | undefined;
    const name = profile?.["name"] as string | undefined ?? "";
    const names = [name, ...(user["aliases"] as readonly string[] | undefined ?? [])];
    return query.toLowerCase().split(/\s+/).every((word) => names.some((value) => value.toLowerCase().includes(word))) ? [{ ...user, name }] : [];
  });
}

export async function lookupNotionUsers(runtime: RuntimeCapabilities, query: string): Promise<readonly JsonObject[]> {
  const cookies = await runtime.cookies.loadSaved("notion");
  if (cookies === null) throw notionAuthError();
  const cookie = cookies.map((value) => `${value.name}=${value.value}`).join("; ");
  const userId = cookies.find((value) => value.name === "notion_user_id")!.value;
  const spaces = await notionPost(runtime, "getSpaces", cookie, {}, {});
  const spaceView = object(object(spaces[userId]!)["space_view"]!);
  const ids = [...new Set(Object.values(spaceView).map((value) => object(value)["spaceId"] as string))];
  const users: JsonObject[] = [];
  for (const spaceId of ids) users.push(...await findNotionUsers(runtime, query, cookie, spaceId, { "x-notion-active-user-header": userId, "x-notion-space-id": spaceId }));
  return [...new Map(users.map((user) => [user["userId"], user])).values()];
}

export async function searchNotion(runtime: RuntimeCapabilities, query: string, options: { filters: JsonObject; sort: JsonObject; limit: number; spaceId?: string }) {
  const cookies = await runtime.cookies.loadSaved("notion");
  if (cookies === null) throw notionAuthError();
  const cookie = cookies.map((value) => `${value.name}=${value.value}`).join("; ");
  const userId = cookies.find((value) => value.name === "notion_user_id")!.value;
  const spaces = await notionPost(runtime, "getSpaces", cookie, {}, {});
  const spaceView = object(object(spaces[userId]!)["space_view"]!);
  const spaceIds = [...new Set(Object.values(spaceView).map((value) => object(value)["spaceId"] as string))];
  if (options.spaceId !== undefined && !spaceIds.includes(options.spaceId)) throw new Error(`Notion workspace is not available: ${options.spaceId}`);
  const filters: Record<string, JsonValue> = {
    isDeletedOnly: false, excludeTemplates: false, navigableBlockContentOnly: false, requireEditPermissions: false,
    includePublicPagesWithoutExplicitAccess: false, ancestors: [], createdBy: [], editedBy: [], lastEditedTime: {},
    createdTime: {}, inTeams: [], excludeSurrogateCollections: false, excludedParentCollectionIds: [], contentStatusFilter: "all_without_archived",
    ...options.filters,
  };
  for (const key of ["createdBy", "editedBy"]) {
    const ids: string[] = [];
    for (const author of filters[key] as string[]) {
      if (/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(author)) ids.push(formatBlockId(author));
      else {
        const matches = await lookupNotionUsers(runtime, author);
        if (matches.length !== 1) throw new Error(`Expected one Notion user for ${author}, found ${matches.length}. Use an exact email or an ID from wire notion users lookup.`);
        ids.push(matches[0]!["userId"] as string);
      }
    }
    filters[key] = ids;
  }
  const searches = [];
  for (const spaceId of options.spaceId === undefined ? spaceIds : [options.spaceId]) {
    const headers = { "x-notion-active-user-header": userId, "x-notion-space-id": spaceId };
    const response = await notionPost(runtime, "search", cookie, {
      type: "BlocksInSpace", query, limit: options.limit, source: "quick_find", filters, sort: options.sort,
      peopleBlocksToInclude: "all", spaceId, excludedBlockIds: [], searchSessionFlowNumber: 1, searchSessionId: randomUUID(), ignoresHighlight: false,
    }, headers);
    const results = (response["results"] as JsonObject[]).map((result) => {
      const block = object(object(object(object(response["recordMap"]!)["block"]!)[result["id"] as string]!)["value"]!);
      const value = object(block["value"]!);
      const highlight = object(result["highlight"] ?? {});
      return {
        id: result["id"] as string,
        title: richTextText(object(value["properties"] ?? {})["title"] ?? []),
        url: `https://www.notion.so/${(result["id"] as string).replaceAll("-", "")}`,
        excerpt: (highlight["text"] as string | undefined ?? "").replace(/<\/?gzkNfoUU>/g, ""),
        created_by_id: value["created_by_id"] as string, last_edited_by_id: value["last_edited_by_id"] as string,
        created_time: value["created_time"] as number, last_edited_time: value["last_edited_time"] as number,
      };
    });
    const ids = [...new Set(results.flatMap((result) => [result.created_by_id, result.last_edited_by_id]))];
    const profiles = ids.length === 0 ? [] : (await notionPost(runtime, "getRecordValues", cookie, { requests: ids.map((id) => ({ table: "notion_user", id })) }, headers))["results"] as JsonObject[];
    const names = new Map(ids.map((id, index) => [id, object(profiles[index]!["value"] ?? {})["name"] as string | undefined]));
    searches.push({ spaceId, total: response["total"] as number, results: results.map((result) => ({ ...result, created_by: names.get(result.created_by_id), last_edited_by: names.get(result.last_edited_by_id) })) });
  }
  return searches;
}

async function resolveNotionEmailMentions(runtime: RuntimeCapabilities, blocks: readonly NotionBlock[], cookie: string, spaceId: string, headers: HeadersInit, mentions: EmailMentions): Promise<void> {
  const segments: NotionRichText = [];
  const visit = (value: JsonValue): void => {
    if (Array.isArray(value)) {
      if (typeof value[0] === "string" && value[0].startsWith("@") && Array.isArray(value[1]) && value[1].some((mark) => Array.isArray(mark) && mark[0] === "a" && typeof mark[1] === "string" && mark[1].startsWith("mailto:"))) segments.push(value);
      else for (const child of value) visit(child);
    } else if (value !== null && typeof value === "object") for (const child of Object.values(value)) visit(child);
  };
  for (const block of blocks) {
    if (block.type === "code" || block.properties["notion_opaque"] !== undefined) continue;
    visit(block.rich_text);
    visit(block.properties);
  }
  if (segments.length === 0) return;
  const response = await notionPost(runtime, "getVisibleUsers", cookie, { spaceId }, headers);
  const users = response["users"] as readonly JsonObject[];
  for (const segment of segments) {
    const marks = segment[1] as JsonValue[][];
    const link = marks.find((mark) => mark[0] === "a" && (mark[1] as string).startsWith("mailto:"))!;
    const email = decodeURIComponent((link[1] as string).slice(7));
    if (!/^[^@\s?]+@[^@\s?]+$/.test(email)) throw new Error(`Invalid mention email: ${email}`);
    const matches = users.filter((user) => (user["aliases"] as readonly string[] | undefined)?.some((alias) => alias.toLowerCase() === email.toLowerCase()));
    if (matches.length !== 1) throw new Error(`Expected one Notion user for ${email}, found ${matches.length}`);
    const id = matches[0]!["userId"] as string;
    mentions[id] = `[${escapeInlineMarkdown(segment[0] as string)}](mailto:${email})`;
    segment[0] = "‣";
    link[0] = "u";
    link[1] = id;
  }
}

async function fetchComments(runtime: RuntimeCapabilities, tree: NotionTree, spaceId: string, cookie: string, headers: HeadersInit): Promise<string> {
  const records: Record<string, Map<string, JsonObject>> = { discussion: new Map(), comment: new Map(), notion_user: new Map(), bot: new Map() };
  let startingAfterId: string | undefined;
  while (true) {
    const data = await notionPost(runtime, "getActivityLog", cookie, { spaceId, navigableBlock: { id: tree.id }, limit: 100, ...(startingAfterId === undefined ? {} : { startingAfterId }) }, headers);
    const recordMap = object(data["recordMap"]!);
    for (const table of Object.keys(records)) {
      if (recordMap[table] === undefined) continue;
      for (const [id, wrapper] of Object.entries(object(recordMap[table]!))) {
        const value = object(object(object(wrapper)["value"]!)["value"]!);
        const previous = records[table]!.get(id);
        if (previous === undefined || (value["version"] as number) >= (previous["version"] as number)) records[table]!.set(id, value);
      }
    }
    const activityIds = data["activityIds"] as string[];
    if (activityIds.length < 100) break;
    startingAfterId = activityIds[activityIds.length - 1]!;
  }
  const blockIds = new Set(sidecarBlocksFromNotionTree(tree).map((block) => block.id));
  const discussions = [...records["discussion"]!.values()].filter((discussion) => blockIds.has(discussion["parent_id"] as string) && discussion["alive"] !== false);
  for (const table of ["comment", "notion_user", "bot"]) {
    const ids = table === "comment" ? discussions.flatMap((discussion) => discussion["comments"] as string[]) : [...records["comment"]!.values()].filter((comment) => comment["alive"] === true && (comment["created_by_table"] ?? "notion_user") === table).map((comment) => comment["created_by_id"] as string);
    const missing = [...new Set(ids)].filter((id) => !records[table]!.has(id));
    if (missing.length === 0) continue;
    const data = await notionPost(runtime, "getRecordValues", cookie, { requests: missing.map((id) => ({ table, id })) }, headers);
    for (const [index, result] of (data["results"] as JsonObject[]).entries()) records[table]!.set(missing[index]!, object(result["value"]!));
  }
  return renderComments(tree.id, discussions, records["comment"]!, new Map([...records["notion_user"]!, ...records["bot"]!]));
}

function renderComments(pageId: string, discussions: readonly JsonObject[], commentsById: ReadonlyMap<string, JsonObject>, users: ReadonlyMap<string, JsonObject>): string {
  const threads = discussions.map((discussion) => {
    const comments = (discussion["comments"] as string[]).map((id) => commentsById.get(id)!).filter((comment) => comment["alive"] === true);
    if (comments.length === 0) return "";
    const context = discussion["context"] === undefined ? "" : renderRichText(discussion["context"]!);
    const link = `https://www.notion.so/${pageId.replaceAll("-", "")}#${(discussion["parent_id"] as string).replaceAll("-", "")}`;
    return [
      `### [${discussion["parent_id"] === pageId ? "Page comment" : "Inline comment"}](${link})${discussion["resolved"] === true ? " (resolved)" : ""}`,
      ...(context === "" ? [] : [context.split("\n").map((line) => `> ${line}`).join("\n")]),
      ...comments.map((comment) => `**${escapeInlineMarkdown(users.get(comment["created_by_id"] as string)!["name"] as string)}** — ${new Date(comment["created_time"] as number).toISOString()}\n\n${renderRichText(comment["text"]!)}`),
    ].join("\n\n");
  }).filter((thread) => thread !== "");
  return threads.length === 0 ? "" : `\n\n<!-- wire:notion-comments -->\n\n## Comments (read-only)\n\n${threads.join("\n\n")}\n\n<!-- /wire:notion-comments -->`;
}

function withoutReadOnlyContent(markdown: string): string {
  let fence: string | undefined;
  const lines = markdown.replace(/\n\n<!-- wire:notion-comments -->[\s\S]*?<!-- \/wire:notion-comments -->/g, "").split("\n");
  return lines.filter((line, index) => {
    const marker = /^ *(`{3,})/.exec(line)?.[1];
    if (marker !== undefined) {
      if (fence === undefined) fence = marker;
      else if (marker.length >= fence.length) fence = undefined;
      return true;
    }
    return fence !== undefined || lines[index - 1]?.trim() !== ":::notion-opaque" || markdownLink(line.trimStart()) === null;
  }).join("\n");
}

function notionDocument(pageId: string, tree: NotionTree, mentions: UserMentions | undefined, emailMentions: EmailMentions, comments: string): FetchedDocument {
  const markdown = renderNotionTreeToMarkdown(tree, mentions, emailMentions) + comments;
  return { title: markdown.split("\n")[0]!.replace(/^# */, ""), markdown, data: notionData(pageId, markdown, tree, mentions, emailMentions) };
}

async function readPage(runtime: RuntimeCapabilities, url: string, pageId: string) {
  if (new URL(url).hostname === "file.notion.so" || new URL(url).pathname.startsWith("/signed/")) url = `https://www.notion.so/${pageId}`;
  const cookies = await runtime.cookies.loadSaved("notion");
  if (cookies === null) throw notionAuthError();
  const cookie = cookies.map((value) => `${value.name}=${value.value}`).join("; ");
  const userId = cookies.find((value) => value.name === "notion_user_id")!.value;
  const csrf = cookies.find((value) => value.name === "csrf")?.value;
  await runtime.http.request(url, { headers: { cookie } });
  const spaces = await notionPost(runtime, "getSpaces", cookie, {}, {});
  const spaceView = object(object(spaces[userId]!)["space_view"]!);
  const initialSpaceId = object(spaceView[Object.keys(spaceView)[0]!]!)["spaceId"] as string;
  const headers = { "x-notion-active-user-header": userId, "x-notion-space-id": initialSpaceId, referer: url, ...(csrf === undefined ? {} : { "x-csrf-token": csrf }) };
  const pageData = await notionPost(runtime, "getRecordValues", cookie, { requests: [{ table: "block", id: pageId }] }, headers);
  const page = object((pageData["results"] as readonly JsonObject[])[0]!["value"]!);
  if (!page) throw new Error(`Cannot read Notion page ${pageId}`);
  const spaceId = page["space_id"] as string;
  return { page, userId, cookie, spaceId, headers: { ...headers, "x-notion-space-id": spaceId } };
}

export async function moveNotionPage(runtime: RuntimeCapabilities, identifier: string, parentIdentifier: string) {
  const pageId = formatBlockId(identifier.toLowerCase());
  const parentId = formatBlockId(parentIdentifier.toLowerCase());
  for (const id of [pageId, parentId]) if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error("Invalid Notion page ID");
  if (pageId === parentId) throw new Error("Cannot move a Notion page under itself or its descendants");
  const url = `https://www.notion.so/${pageId}`;
  const { page, cookie, spaceId, headers, userId } = await readPage(runtime, url, pageId);
  const read = async (id: string, table = "block") => {
    const response = await notionPost(runtime, "getRecordValues", cookie, { requests: [{ table, id }] }, headers);
    const value = (response["results"] as readonly JsonObject[])[0]?.["value"] as JsonObject | undefined;
    if (!value) throw new Error(`Cannot read Notion ${table} ${id}`);
    return value;
  };
  const parent = await read(parentId);
  if (page["type"] !== "page" || page["alive"] !== true || parent["type"] !== "page" || parent["alive"] !== true) throw new Error("Moving requires two active Notion pages");
  if (parent["space_id"] !== spaceId) throw new Error("Moving Notion pages across workspaces is not supported");
  if (page["parent_table"] !== "block" && page["parent_table"] !== "space") throw new Error("Only Notion pages under another page or at the workspace root can be moved");
  const result = { url, parent_url: `https://www.notion.so/${parentId}` };
  if (page["parent_table"] === "block" && page["parent_id"] === parentId && (parent["content"] as readonly string[] | undefined)?.includes(pageId)) return result;
  let ancestor = parent;
  const visited = new Set<string>([parentId]);
  while (ancestor["parent_table"] !== "space") {
    const id = ancestor["parent_id"] as string;
    if (id === pageId) throw new Error("Cannot move a Notion page under itself or its descendants");
    if (visited.has(id)) throw new Error("Notion parent hierarchy contains a cycle");
    if (ancestor["parent_table"] !== "block" && ancestor["parent_table"] !== "collection" && ancestor["parent_table"] !== "team") throw new Error("Cannot verify Notion destination ancestry");
    visited.add(id);
    ancestor = await read(id, ancestor["parent_table"] as string);
  }
  const previousParentId = page["parent_id"] as string;
  if (page["parent_table"] === "block") await read(previousParentId);
  const operations: NotionOperation[] = [];
  if (page["parent_table"] === "block") operations.push({ pointer: pointer(previousParentId, spaceId), path: ["content"], command: "listRemove", args: { id: pageId } });
  operations.push(
    { pointer: pointer(pageId, spaceId), path: [], command: "update", args: { parent_id: parentId, parent_table: "block", last_edited_time: runtime.clock.now().getTime(), last_edited_by_table: "notion_user", last_edited_by_id: userId } },
    { pointer: pointer(parentId, spaceId), path: ["content"], command: "listAfter", args: { id: pageId } },
  );
  await notionPost(runtime, "saveTransactionsFanout", cookie, { requestId: randomUUID(), transactions: [{ id: randomUUID(), spaceId, operations }] }, headers);
  const moved = await read(pageId);
  const destination = await read(parentId);
  if (moved["parent_table"] !== "block" || moved["parent_id"] !== parentId || !(destination["content"] as readonly string[] | undefined)?.includes(pageId)) throw new Error("Notion did not confirm the page move");
  if (page["parent_table"] === "block" && previousParentId !== parentId && ((await read(previousParentId))["content"] as readonly string[] | undefined)?.includes(pageId)) throw new Error("Notion did not remove the page from its previous parent");
  return result;
}

export async function shareNotionWithOrg(runtime: RuntimeCapabilities, identifier: string): Promise<string> {
  const pageId = formatBlockId(identifier);
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(pageId)) throw new Error("Invalid Notion page ID");
  const url = `https://www.notion.so/${pageId}`;
  const { page, cookie, spaceId, headers } = await readPage(runtime, url, pageId);
  if (page["type"] !== "page" || page["alive"] !== true) throw new Error("Expected an active Notion page");
  const hasAccess = (block: JsonObject) => (block["permissions"] as readonly JsonObject[] | undefined)?.some(
    entry => entry["type"] === "space_permission" && ["reader", "comment_only", "editor", "read_and_write"].includes(entry["role"] as string),
  );
  if (!hasAccess(page)) {
    const operation = { pointer: pointer(pageId, spaceId), path: ["permissions"], command: "setPermissionItem", args: { type: "space_permission", role: "reader" } };
    await notionPost(runtime, "saveTransactionsFanout", cookie, { requestId: randomUUID(), transactions: [{ id: randomUUID(), spaceId, operations: [operation] }] }, headers);
    const result = await notionPost(runtime, "getRecordValues", cookie, { requests: [{ table: "block", id: pageId }] }, headers);
    if (!hasAccess(object((result["results"] as readonly JsonObject[])[0]!["value"]!))) throw new Error("Notion did not confirm workspace access");
  }
  return url;
}

async function fetchTree(runtime: RuntimeCapabilities, url: string, source: Source): Promise<Readonly<{ tree: NotionTree; userId: string; spaceId: string; cookie: string; headers: HeadersInit; comments: string }>> {
  const pageId = formatBlockId(source.identifier);
  const { page, userId, cookie, spaceId, headers } = await readPage(runtime, url, pageId);
  const blocks = new Map<string, JsonObject>([[pageId, page]]);
  while (true) {
    const missing = new Set<string>();
    const pending = [pageId];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const idValue = pending.pop()!;
      if (visited.has(idValue)) continue;
      visited.add(idValue);
      const block = blocks.get(idValue);
      if (block === undefined) {
        missing.add(idValue);
        continue;
      }
      if (idValue !== pageId && block["type"] === "page") continue;
      for (const child of block["content"] as readonly string[] | undefined ?? []) pending.push(child);
    }
    if (missing.size === 0) break;
    const missingIds = [...missing];
    const data = await notionPost(runtime, "getRecordValues", cookie, { requests: missingIds.map((idValue) => ({ table: "block", id: idValue })) }, headers);
    for (const [index, result] of (data["results"] as readonly JsonObject[]).entries()) {
      const block = object(result["value"]!);
      blocks.set((block["id"] as string | undefined) ?? missingIds[index]!, block);
    }
  }
  const build = (idValue: string): NotionTree => {
    const block = blocks.get(idValue)!;
    if (idValue !== pageId && block["type"] === "page") return { id: idValue, block, children: [] };
    return { id: idValue, block, children: (block["content"] as readonly string[] | undefined ?? []).filter((child) => blocks.get(child)?.["alive"] !== false).map(build) };
  };
  const tree = build(pageId);
  const comments = await fetchComments(runtime, tree, spaceId, cookie, headers);
  return { tree, userId, spaceId, cookie, headers, comments };
}

export async function fetchNotionDocument(runtime: RuntimeCapabilities, url: string, source: Source): Promise<FetchedDocument> {
  const { tree, comments } = await fetchTree(runtime, url, source);
  return notionDocument(source.identifier, tree, undefined, {}, comments);
}

export async function previewNotionDocument(runtime: RuntimeCapabilities, url: string, source: Source, pdfMarkdown: (bytes: Uint8Array) => string | null): Promise<FetchedDocument> {
  const { tree, comments, cookie } = await fetchTree(runtime, url, source);
  const document = notionDocument(source.identifier, tree, undefined, {}, comments);
  const data = object(document.data);
  const attachment = (data["attachments"] as Attachment[] | undefined)?.find(item => item.block_id === tree.id);
  if (attachment === undefined || (tree.block["type"] !== "pdf" && !(tree.block["type"] === "file" && /\.pdf$/i.test(attachment.name)))) return document;
  const contents = await downloadAttachment(runtime, attachment, cookie);
  const markdown = `${document.markdown}\n\n${pdfMarkdown(contents) ?? "This PDF has no extractable text.\n"}`;
  return { ...document, markdown, data: { ...data, markdown } };
}

async function downloadAttachment(runtime: RuntimeCapabilities, attachment: Attachment, cookie: string): Promise<Uint8Array> {
  const signed = await notionPost(runtime, "getSignedFileUrls", cookie, { urls: [{ url: attachment.source, permissionRecord: { table: "block", id: attachment.block_id, spaceId: attachment.space_id } }] }, {});
  const url = (signed["signedUrls"] as string[])[0]!;
  const target = new URL(url);
  if (target.protocol !== "https:") throw new Error("Unexpected Notion attachment download protocol");
  const response = await runtime.http.request(url, { ...(target.hostname === "file.notion.so" ? { headers: { cookie }, redirect: "error" as const } : {}) });
  if (!response.ok) throw new Error(`Notion attachment download failed: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

export async function downloadNotionDirectory(runtime: RuntimeCapabilities, url: string, source: Source, write: DownloadWriter, _addMarkdown?: AddMarkdown, destination?: string): Promise<DownloadedDocument | null> {
  const cookies = await runtime.cookies.loadSaved("notion");
  if (cookies === null) throw notionAuthError();
  const cookie = cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  const headers = { "x-notion-active-user-header": cookies.find(({ name }) => name === "notion_user_id")!.value, referer: url };
  const rootId = formatBlockId(source.identifier);
  const blocks = new Map<string, JsonObject>();
  const read = async (table: string, ids: readonly string[], records: Map<string, JsonObject>) => {
    for (let start = 0; start < ids.length; start += 100) {
      const spaceId = blocks.get(rootId)?.["space_id"];
      const requests = ids.slice(start, start + 100).map((id) => ({ pointer: { table, id, ...(spaceId === undefined ? {} : { spaceId }) }, version: -1 }));
      const data = await notionPost(runtime, "syncRecordValues", cookie, { requests }, headers);
      const returned = object(object(data["recordMap"]!)[table] ?? {});
      for (const { pointer: { id } } of requests) {
        if (returned[id] === undefined) continue;
        const value = object(object(returned[id])["value"]!)["value"];
        if (value !== undefined) records.set(id, object(value));
      }
    }
  };
  const seen = new Set<string>([rootId]);
  let pending = [rootId];
  while (pending.length > 0) {
    await read("block", pending, blocks);
    const next: string[] = [];
    for (const id of pending) {
      const block = blocks.get(id);
      if (block === undefined || block["alive"] === false) continue;
      for (const child of block["content"] as readonly string[] | undefined ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        next.push(child);
      }
    }
    pending = next;
  }
  const root = blocks.get(rootId);
  if (root === undefined || root["alive"] === false) throw new Error(`Notion page is unavailable: ${url}`);
  if (![...blocks.values()].some((block) => block !== root && block["alive"] !== false && block["type"] === "page")) return null;

  const discussions = new Map<string, JsonObject>(), comments = new Map<string, JsonObject>(), users = new Map<string, JsonObject>();
  const live = [...blocks.values()].filter((block) => block["alive"] !== false);
  await read("discussion", [...new Set(live.flatMap((block) => block["discussions"] as string[] | undefined ?? []))], discussions);
  await read("comment", [...new Set([...discussions.values()].flatMap((discussion) => discussion["comments"] as string[]))], comments);
  for (const table of ["notion_user", "bot"]) {
    const authors = [...comments.values()].filter((comment) => comment["alive"] === true && comment["created_by_table"] === table);
    await read(table, [...new Set(authors.map((comment) => text(comment["created_by_id"]!)))], users);
  }

  const paths = new Map<string, string>();
  const directoryName = (page: JsonObject) => {
    const slug = markdownFilename(richTextText(object(page["properties"] ?? {})["title"] ?? [])).slice(0, -3);
    return `${[...slug].slice(0, 48).join("")}-${text(page["id"]!).replaceAll("-", "")}`;
  };
  const exportPage = async (page: JsonObject, directory: string): Promise<DownloadedDocument> => {
    const id = text(page["id"]!);
    const path = posix.join(directory, "index.md");
    paths.set(id, path);
    const threads: JsonObject[] = [];
    const build = async (blockId: string, pageRoot: boolean): Promise<NotionTree> => {
      const block = blocks.get(blockId);
      if (block === undefined || (!pageRoot && block["type"] === "page")) {
        let label = "Unavailable Notion block";
        let href = `https://www.notion.so/${blockId.replaceAll("-", "")}`;
        if (block !== undefined) {
          label = richTextText(object(block["properties"] ?? {})["title"] ?? []) || "Untitled";
          if (!paths.has(blockId)) {
            const child = await exportPage(block, posix.join(directory, directoryName(block)));
            await write(child.path, child.markdown);
          }
          href = posix.relative(directory, paths.get(blockId)!);
        }
        return { id: blockId, block: { type: "text", properties: { title: [[label, [["a", href]]]] } }, children: [] };
      }
      for (const threadId of block["discussions"] as string[] | undefined ?? []) {
        const thread = discussions.get(threadId);
        if (thread !== undefined && thread["alive"] !== false) threads.push(thread);
      }
      const children: NotionTree[] = [];
      for (const child of block["content"] as string[] | undefined ?? []) {
        if (blocks.get(child)?.["alive"] !== false) children.push(await build(child, false));
      }
      return { id: blockId, block, children };
    };
    const tree = await build(id, true);
    const markdown = renderNotionTreeToMarkdown(tree, undefined, {}, true) + renderComments(id, threads, comments, users);
    const document = { title: richTextText(object(page["properties"]!)["title"]!), markdown, data: notionData(id, markdown, tree, undefined) };
    return { path, ...destination === undefined ? document : await materializeNotionDocument(runtime, document, resolve(destination, path)) };
  };
  return exportPage(root, directoryName(root));
}

function replaceIframeSources(markdown: string, sources: ReadonlyMap<string, string>): string {
  let fence: string | undefined;
  return markdown.split("\n").map((line) => {
    const marker = /^ *(`{3,})/.exec(line)?.[1];
    if (marker !== undefined) {
      if (fence === undefined) fence = marker;
      else if (marker.length >= fence.length) fence = undefined;
      return line;
    }
    if (fence !== undefined) return line;
    return line.replace(/^( *<iframe\s+[^\n]*?src=)(["'])(.*?)\2/, (match, prefix: string, quote: string, source: string) => {
      const replacement = sources.get(unescapeHtml(source));
      return replacement === undefined ? match : `${prefix}${quote}${escapeHtml(replacement)}${quote}`;
    });
  }).join("\n");
}

function replaceAttachmentLinks(markdown: string, sources: ReadonlyMap<string, string>): string {
  let fence: string | undefined;
  return markdown.split("\n").map((line) => {
    const marker = /^ *(`{3,})/.exec(line)?.[1];
    if (marker !== undefined) {
      if (fence === undefined) fence = marker;
      else if (marker.length >= fence.length) fence = undefined;
      return line;
    }
    if (fence !== undefined) return line;
    return line.replace(/^( *!?\[.*\]\()(.+)(\))$/, (match, prefix: string, source: string, suffix: string) => {
      const replacement = sources.get(source);
      return replacement === undefined ? match : `${prefix}${replacement}${suffix}`;
    });
  }).join("\n");
}

export async function materializeNotionDocument(runtime: RuntimeCapabilities, document: FetchedDocument, markdownPath: string, previous?: JsonValue): Promise<FetchedDocument> {
  const data = object(document.data);
  const embeds = data["html_embeds"] as HtmlEmbed[] | undefined;
  const attachments = data["attachments"] as Attachment[] | undefined ?? [];
  if ((embeds === undefined || embeds.length === 0) && attachments.length === 0) return document;
  const known = data["html_assets"] as HtmlAsset[] | undefined ?? (previous === undefined ? [] : object(previous)["html_assets"] as HtmlAsset[] | undefined ?? []);
  const assets: HtmlAsset[] = [];
  const sources = new Map<string, string>();
  for (const embed of embeds ?? []) {
    let asset = known.find((item) => item.source === embed.source);
    if (asset === undefined || !await runtime.filesystem.exists(asset.path)) {
      const cookies = await runtime.cookies.loadSaved("notion");
      if (cookies === null) throw notionAuthError();
      const cookie = cookies.map((value) => `${value.name}=${value.value}`).join("; ");
      const signed = await notionPost(runtime, "getSignedFileUrls", cookie, { urls: [{ url: embed.source, permissionRecord: { table: "block", id: embed.block_id, spaceId: embed.space_id } }] }, {});
      const url = (signed["signedUrls"] as string[])[0]!;
      const target = new URL(url);
      if (target.protocol !== "https:" || target.hostname !== "file.notion.so") throw new Error("Unexpected Notion HTML download host");
      const response = await runtime.http.request(url, { headers: { cookie } });
      if (!response.ok) throw new Error(`Notion HTML download failed: ${response.status}`);
      const contents = await response.text();
      const path = asset?.path ?? resolve(dirname(markdownPath), `${basename(markdownPath, extname(markdownPath))}.assets`, `${embed.source.split(":")[1]!}.html`);
      if (await runtime.filesystem.exists(path) && await runtime.filesystem.readText(path) !== contents) throw new Error(`Local HTML edits exist: ${path}`);
      await runtime.filesystem.writeText(path, contents);
      asset = { source: embed.source, path, hash: hash(contents) };
    }
    assets.push(asset);
    sources.set(embed.source, pathToFileURL(asset.path).href);
  }
  const remoteMarkdown = data["remote_markdown"] as string | undefined ?? document.markdown;
  const attachmentAssets: AttachmentAsset[] = [];
  const attachmentSources = new Map<string, string>();
  const previousAttachments = data["attachment_assets"] as AttachmentAsset[] | undefined ?? (previous === undefined ? [] : object(previous)["attachment_assets"] as AttachmentAsset[] | undefined ?? []);
  for (const attachment of attachments) {
    const known = previousAttachments.find((asset) => asset.source === attachment.source);
    const name = attachment.name.replace(/[/\\<>:"|?*\x00-\x1f]/g, "_");
    const extension = extname(name);
    const filename = [...basename(name, extension)].slice(0, 40).join("") + [...extension].slice(0, 16).join("");
    const key = createHash("sha256").update(attachment.source).digest("hex").slice(0, 16);
    const path = known?.path ?? resolve(dirname(markdownPath), `${basename(markdownPath, extname(markdownPath))}.assets`, `${key}-${filename}`);
    if (!known || !await runtime.filesystem.exists(path)) {
      if (!runtime.filesystem.readBytes || !runtime.filesystem.writeBytes) throw new Error("This filesystem does not support binary downloads");
      const cookies = await runtime.cookies.loadSaved("notion");
      if (cookies === null) throw notionAuthError();
      const cookie = cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
      const contents = await downloadAttachment(runtime, attachment, cookie);
      if (await runtime.filesystem.exists(path) && !Buffer.from(await runtime.filesystem.readBytes(path)).equals(contents)) throw new Error(`Local attachment edits exist: ${path}`);
      await runtime.filesystem.writeBytes(path, contents);
    }
    attachmentAssets.push({ source: attachment.source, path });
    attachmentSources.set(encodeURI(attachment.source), pathToFileURL(path).href);
  }
  const markdown = replaceAttachmentLinks(replaceIframeSources(remoteMarkdown, sources), attachmentSources);
  return { ...document, markdown, data: { ...data, markdown, remote_markdown: remoteMarkdown, html_assets: assets, attachment_assets: attachmentAssets } };
}

async function uploadHtmlEmbeds(runtime: RuntimeCapabilities, blocks: readonly NotionBlock[], markdownPath: string, pageId: string, spaceId: string, cookie: string, headers: HeadersInit, assets: HtmlAsset[]): Promise<void> {
  for (const block of blocks) {
    const source = block.properties["source"] as string | undefined;
    if (block.type !== "embed" || source === undefined || source.startsWith("attachment:") || /^https?:/.test(source)) continue;
    const path = source.startsWith("file:") ? fileURLToPath(new URL(source)) : resolve(dirname(markdownPath), source);
    if (!/\.html?$/i.test(path)) throw new Error(`HTML embed must reference an HTML file: ${path}`);
    const contents = await runtime.filesystem.readText(path);
    const uploaded = assets.find((asset) => asset.path === path && asset.hash === hash(contents));
    if (uploaded !== undefined) {
      (block.properties as Record<string, JsonValue>)["source"] = uploaded.source;
      continue;
    }
    const upload = await notionPost(runtime, "getUploadFileUrl", cookie, { bucket: "secure", contentType: "text/html", name: basename(path), record: { table: "block", id: pageId, spaceId } }, headers);
    const body = new FormData();
    for (const [key, value] of Object.entries(object(upload["fields"]!))) body.append(key, text(value));
    body.append("file", new Blob([contents], { type: "text/html" }), basename(path));
    const response = await runtime.http.request(text(upload["signedUploadPostUrl"]!), { method: "POST", headers: upload["postHeaders"] as Record<string, string>, body });
    if (!response.ok) throw new Error(`Notion HTML upload failed: ${response.status}`);
    const uploadedSource = text(upload["url"]!);
    (block.properties as Record<string, JsonValue>)["source"] = uploadedSource;
    assets.push({ source: uploadedSource, path, hash: hash(contents) });
  }
}

export async function uploadNotionDocument(runtime: RuntimeCapabilities, markdown: string, markdownPath: string, icon?: string): Promise<UploadedDocument> {
  const split = splitTitle(withoutReadOnlyContent(markdown));
  if (split.title === "") throw new Error("Markdown document requires a first heading");
  const cookies = await runtime.cookies.loadSaved("notion");
  if (cookies === null) throw notionAuthError();
  const cookie = cookies.map((value) => `${value.name}=${value.value}`).join("; ");
  const userId = cookies.find((value) => value.name === "notion_user_id")!.value;
  const csrf = cookies.find((value) => value.name === "csrf")?.value;
  const spaces = await notionPost(runtime, "getSpaces", cookie, {}, {});
  const spaceView = object(object(spaces[userId]!)["space_view"]!);
  if (Object.keys(spaceView).length !== 1) throw new Error("Notion upload requires an explicit target workspace.");
  const spaceId = object(spaceView[Object.keys(spaceView)[0]!]!)["spaceId"] as string;
  const pageId = randomUUID();
  const compactPageId = pageId.replaceAll("-", "");
  const currentTime = runtime.clock.now().getTime();
  const headers = { "x-notion-active-user-header": userId, "x-notion-space-id": spaceId, referer: `https://www.notion.so/${compactPageId}`, ...(csrf === undefined ? {} : { "x-csrf-token": csrf }) };
  const pageOperation: NotionOperation = {
    pointer: pointer(pageId, spaceId),
    path: [],
    command: "set",
    args: {
      id: pageId,
      type: "page",
      properties: { title: titleRichText(split.title) },
      space_id: spaceId,
      created_time: currentTime,
      created_by_table: "notion_user",
      created_by_id: userId,
      last_edited_time: currentTime,
      last_edited_by_table: "notion_user",
      last_edited_by_id: userId,
      parent_id: spaceId,
      parent_table: "space",
      alive: true,
      permissions: [{ type: "user_permission", role: "editor", user_id: userId }],
    },
  };
  const pageOperations = [pageOperation];
  if (icon !== undefined) pageOperations.push({ pointer: pointer(pageId, spaceId), path: ["format", "page_icon"], command: "set", args: icon });
  const localBlocks = parseNotionMarkdown(split.body);
  const assets: HtmlAsset[] = [];
  const hasEmbeds = localBlocks.some((block) => block.type === "embed" && block.properties["source"] !== undefined);
  if (hasEmbeds) {
    await notionPost(runtime, "saveTransactionsFanout", cookie, { requestId: randomUUID(), transactions: [{ id: randomUUID(), spaceId, operations: pageOperations }] }, headers);
    await uploadHtmlEmbeds(runtime, localBlocks, markdownPath, pageId, spaceId, cookie, headers, assets);
  }
  const emailMentions: EmailMentions = {};
  await resolveNotionEmailMentions(runtime, localBlocks, cookie, spaceId, headers, emailMentions);
  const operations = [...(hasEmbeds ? [] : pageOperations), ...buildNotionCreateOperations(localBlocks, pageId, spaceId, userId, currentTime).operations];
  await notionPost(runtime, "saveTransactionsFanout", cookie, { requestId: randomUUID(), transactions: [{ id: randomUUID(), spaceId, operations }] }, headers);
  const pageTree: NotionTree = {
    id: pageId,
    block: { ...object(pageOperation.args!), ...(icon === undefined ? {} : { format: { page_icon: icon } }) },
    children: localTree(localBlocks).map((node) => outputNode(node, undefined, pageId, { spaceId, userId }, currentTime)),
  };
  const output = renderNotionTreeToMarkdown(pageTree, undefined, emailMentions);
  const slug = split.title.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const document = await materializeNotionDocument(runtime, { title: split.title, markdown: output, data: { ...notionData(compactPageId, output, pageTree, undefined, emailMentions), html_assets: assets } }, markdownPath);
  return { ...document, url: slug === "" ? `https://www.notion.so/${compactPageId}` : `https://www.notion.so/${slug}-${compactPageId}` };
}

function splitTitle(markdown: string): Readonly<{ title: string; body: string }> {
  const lines = markdown.replace(/^\ufeff/, "").split("\n");
  const first = lines[0]!.trimStart();
  if (first === "#") return { title: "", body: lines.slice(1).join("\n") };
  if (/^#{1,6}\s+\S/.test(first)) return { title: first.replace(/^#+\s+/, "").trim(), body: lines.slice(1).join("\n") };
  return { title: "", body: markdown };
}

export async function synchronizeNotionDocument(runtime: RuntimeCapabilities, url: string, source: Source, base: JsonValue, markdown: string, markdownPath: string, observeRemote?: (remote: FetchedDocument) => void | Promise<void>, requireConditionalWrite = false, _expectedFile?: string, icon?: string): Promise<SynchronizedDocument> {
  const data = object(base);
  const assets = [...(data["html_assets"] as HtmlAsset[] | undefined ?? [])];
  const attachmentAssets = data["attachment_assets"] as AttachmentAsset[] | undefined ?? [];
  markdown = replaceAttachmentLinks(markdown, new Map(attachmentAssets.map((asset) => [pathToFileURL(asset.path).href, encodeURI(asset.source)])));
  const sources = new Map<string, string>();
  for (const block of parseNotionMarkdown(splitTitle(withoutReadOnlyContent(markdown)).body)) {
    const src = block.properties["source"] as string | undefined;
    if (block.type !== "embed" || src === undefined || src.startsWith("attachment:") || /^https?:/.test(src)) continue;
    const path = src.startsWith("file:") ? fileURLToPath(src) : resolve(dirname(markdownPath), src);
    const digest = hash(await runtime.filesystem.readText(path));
    const asset = assets.find((item) => item.path === path && item.hash === digest);
    sources.set(src, asset?.source ?? `${pathToFileURL(path).href}#${digest}`);
  }
  const remoteBase = { ...data, markdown: data["remote_markdown"] ?? data["markdown"]! };
  const result = await synchronizeNotionContent(runtime, url, source, remoteBase, replaceIframeSources(markdown, sources), markdownPath, assets, async (remote) => { await observeRemote?.(await materializeNotionDocument(runtime, { ...remote, data: { ...object(remote.data), html_assets: assets, attachment_assets: attachmentAssets } }, markdownPath)); }, requireConditionalWrite, icon);
  return { ...await materializeNotionDocument(runtime, { ...result, data: { ...object(result.data), html_assets: assets, attachment_assets: attachmentAssets } }, markdownPath), wroteRemote: result.wroteRemote! };
}

async function synchronizeNotionContent(runtime: RuntimeCapabilities, url: string, source: Source, base: JsonValue, markdown: string, markdownPath: string, assets: HtmlAsset[], observeRemote: (remote: FetchedDocument) => Promise<void>, requireConditionalWrite: boolean, icon?: string): Promise<SynchronizedDocument> {
  const remote = await fetchTree(runtime, url, source);
  if (icon !== undefined && remote.tree.block["type"] !== "page") throw new Error("--icon is only supported for Notion page blocks");
  const format = object(remote.tree.block["format"] ?? {});
  const iconChanged = icon !== undefined && icon !== format["page_icon"];
  let expectedRemote = remote.tree;
  const save = async (operations: readonly NotionOperation[]) => {
    if (operations.length === 0) return;
    if (requireConditionalWrite) {
      const latest = await fetchTree(runtime, url, source);
      if (compact(latest.tree) !== compact(expectedRemote)) {
        await observeRemote?.(notionDocument(latest.tree.id, latest.tree, mentions, emailMentions, latest.comments));
        throw new WireMergeConflict("Notion changed while preparing the save");
      }
    }
    await notionPost(runtime, "saveTransactionsFanout", remote.cookie, { requestId: randomUUID(), transactions: [{ id: randomUUID(), spaceId: remote.spaceId, operations }] }, remote.headers);
  };
  const baseObject = object(base);
  const mentions = baseUserMentions(baseObject);
  const emailMentions = { ...(baseObject["email_mentions"] as EmailMentions | undefined) };
  const observed = notionDocument(remote.tree.id, remote.tree, mentions, { ...emailMentions }, remote.comments);
  await observeRemote?.(observed);
  const finish = async (tree: NotionTree, operations: NotionOperation[] = []): Promise<SynchronizedDocument> => {
    const wroteRemote = operations.length > 0;
    if (iconChanged) {
      operations.push({ pointer: pointer(tree.id, remote.spaceId), path: ["format", "page_icon"], command: "set", args: icon });
      tree = { ...tree, block: { ...tree.block, format: { ...format, page_icon: icon } } };
    }
    await save(operations);
    return { ...notionDocument(tree.id, tree, mentions, emailMentions, remote.comments), wroteRemote };
  };
  const currentMarkdown = withoutReadOnlyContent(observed.markdown);
  const baseMarkdown = baseObject["markdown"] === undefined ? undefined : withoutReadOnlyContent(baseObject["markdown"] as string);
  let split = splitTitle(withoutReadOnlyContent(markdown));
  const currentSplit = splitTitle(currentMarkdown);
  const baseSplit = baseMarkdown === undefined ? undefined : splitTitle(baseMarkdown);
  let fieldMerged = false;
  if (baseSplit !== undefined) {
    const localTitleChanged = baseSplit.title !== split.title;
    const remoteTitleChanged = baseSplit.title !== currentSplit.title;
    const localBodyChanged = baseSplit.body !== split.body;
    const remoteBodyChanged = baseSplit.body !== currentSplit.body;
    if (localTitleChanged && remoteTitleChanged && split.title !== "" && split.title !== currentSplit.title || localBodyChanged && remoteBodyChanged && split.body !== currentSplit.body) throw new WireMergeConflict("Markdown and Notion changed since last sync");
    if ((localTitleChanged || localBodyChanged) && (remoteTitleChanged || remoteBodyChanged)) {
      split = { title: localTitleChanged ? split.title : currentSplit.title, body: localBodyChanged ? split.body : currentSplit.body };
      fieldMerged = true;
    }
  }
  const targetMarkdown = split.title === "" ? split.body : `# ${split.title}\n${split.body}`;
  if (mentions === undefined && split.body === currentSplit.body && (baseSplit === undefined || baseSplit.body === currentSplit.body)) {
    if (baseSplit !== undefined) {
      const localTitleChanged = baseSplit.title !== split.title;
      const remoteTitleChanged = baseSplit.title !== currentSplit.title;
      if (!localTitleChanged && remoteTitleChanged) return finish(remote.tree);
      if (localTitleChanged && remoteTitleChanged && split.title !== currentSplit.title) throw new WireMergeConflict("Markdown and Notion changed since last sync");
      if (localTitleChanged && remoteTitleChanged) return finish(remote.tree);
    }
    const titleRich = split.title === "" ? object(remote.tree.block["properties"]!)["title"]! as NotionRichText : titleRichText(split.title);
    const titleChanged = split.title !== "" && compact(object(remote.tree.block["properties"]!)["title"]!) !== compact(titleRich);
    const operations: NotionOperation[] = titleChanged ? [{ pointer: pointer(remote.tree.id, remote.spaceId), path: ["properties", "title"], command: "updateBlockPropertyValue", args: { primitiveOp: { command: "set", args: titleRich } } }, { pointer: pointer(remote.tree.id, remote.spaceId), path: ["last_edited_time"], command: "set", args: runtime.clock.now().getTime() }] : [];
    const outputTree: NotionTree = { ...remote.tree, block: { ...remote.tree.block, properties: { ...object(remote.tree.block["properties"]!), title: titleRich } } };
    return finish(outputTree, operations);
  }
  if (baseMarkdown !== undefined) {
    const localChanged = baseMarkdown !== targetMarkdown;
    const remoteChanged = baseMarkdown !== currentMarkdown;
    if (!localChanged && remoteChanged) return finish(remote.tree);
    if (localChanged && remoteChanged && targetMarkdown !== currentMarkdown && !fieldMerged) throw new WireMergeConflict("Markdown and Notion changed since last sync");
    if (localChanged && remoteChanged && targetMarkdown === currentMarkdown) return finish(remote.tree);
  }
  const localBody = mentions === undefined ? split.body : hydrateUserMentions(split.body, mentions);
  const localBlocks = parseNotionMarkdown(localBody);
  const assetCount = assets.length;
  await uploadHtmlEmbeds(runtime, localBlocks, markdownPath, remote.tree.id, remote.spaceId, remote.cookie, remote.headers, assets);
  const uploads = assets.slice(assetCount);
  if (uploads.length > 0) expectedRemote = { ...remote.tree, block: { ...remote.tree.block, version: (remote.tree.block["version"] as number) + uploads.length, file_ids: [...(remote.tree.block["file_ids"] as string[] | undefined ?? []), ...uploads.map((asset) => asset.source.split(":")[1]!)] } };
  await resolveNotionEmailMentions(runtime, localBlocks, remote.cookie, remote.spaceId, remote.headers, emailMentions);
  const ambient = { spaceId: remote.spaceId, userId: remote.userId, currentTime: runtime.clock.now().getTime() };
  const diffResult = diffNotionBlockTrees(remote.tree, localBlocks, sidecarBlocksFromNotionTree(remote.tree), ambient);
  const operations = [...diffResult.operations];
  const titleRich = split.title === "" ? object(remote.tree.block["properties"]!)["title"]! as NotionRichText : titleRichText(split.title);
  if (split.title !== "" && compact(object(remote.tree.block["properties"]!)["title"]!) !== compact(titleRich)) operations.unshift({ pointer: pointer(remote.tree.id, remote.spaceId), path: ["properties", "title"], command: "updateBlockPropertyValue", args: { primitiveOp: { command: "set", args: titleRich } } });
  const outputTree: NotionTree = { id: remote.tree.id, block: { ...remote.tree.block, properties: { ...object(remote.tree.block["properties"]!), title: titleRich } }, children: localTree(localBlocks).map((node, index) => outputNode(node, remote.tree.children[index], remote.tree.id, remote, ambient.currentTime)) };
  return finish(outputTree, operations);
}
