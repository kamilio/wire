import { defineService } from "wire-core";
import type { RuntimeCapabilities } from "wire-core";
import { downloadNotionDirectory, fetchNotionDocument, materializeNotionDocument, synchronizeNotionDocument, uploadNotionDocument } from "./notion-sync.js";

const notionPageId = /[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i;

function blockId(url: URL): string | undefined {
  if (url.hostname === "file.notion.so" || url.pathname.startsWith("/signed/")) {
    const id = url.searchParams.get("id");
    return url.searchParams.get("table") === "block" && id !== null && notionPageId.exec(id)?.[0] === id ? id : undefined;
  }
  return notionPageId.exec(url.pathname)?.[0];
}

export const notionService = defineService<RuntimeCapabilities>({
  name: "notion",
  matches: (url) => (url.hostname === "www.notion.so" || url.hostname === "notion.so" || url.hostname === "file.notion.so" || url.hostname === "app.notion.com" || url.hostname.endsWith(".notion.site")) && blockId(url) !== undefined,
  parse: (url) => Object.freeze({ service: "notion", identifier: blockId(url)!.replaceAll("-", "").toLowerCase(), type: "document" }),
  fetch: fetchNotionDocument,
  download: downloadNotionDirectory,
  materialize: materializeNotionDocument,
  synchronize: synchronizeNotionDocument,
  upload: uploadNotionDocument,
});
