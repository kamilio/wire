import type { AddMarkdown, DownloadedDocument, DownloadWriter, FetchedDocument, JsonObject, JsonValue, Source, SynchronizedDocument, UploadedDocument } from "wire-core";
import type { RuntimeCapabilities } from "wire-core";
export type NotionRichText = JsonValue[][];
export type NotionBlock = Readonly<{
    type: string;
    content: string;
    properties: JsonObject;
    rich_text: NotionRichText;
    indent: number;
}>;
export type NotionTree = Readonly<{
    id: string;
    block: JsonObject;
    children: readonly NotionTree[];
}>;
export type NotionOperation = Readonly<{
    pointer: JsonObject;
    path: readonly JsonValue[];
    command: string;
    args: JsonValue;
}>;
export type NotionSidecarBlock = Readonly<{
    id: string;
    path: readonly number[];
    type: string;
    hash: string;
    snapshot: JsonObject;
}>;
export type NotionDiffSummary = Readonly<{
    inserted: number;
    updated: number;
    deleted: number;
    moved: number;
}>;
type UserMentions = Readonly<Record<string, string>>;
type EmailMentions = Record<string, string>;
export declare function parseNotionMarkdown(markdown: string): readonly NotionBlock[];
export declare function buildNotionCreateOperations(blocks: readonly NotionBlock[], pageId: string, spaceId: string, userId: string, currentTime: number, createId?: () => string, initialTableColumnOrder?: readonly string[]): Readonly<{
    operations: readonly NotionOperation[];
    topLevelIds: readonly string[];
}>;
export declare function notionBlockContentHash(block: NotionBlock | JsonObject, columnOrder?: readonly string[]): string;
export declare function sidecarBlocksFromNotionTree(tree: NotionTree): readonly NotionSidecarBlock[];
export declare function diffNotionBlockTrees(remoteTree: NotionTree, localBlocks: readonly NotionBlock[], _sidecarBlocks: readonly NotionSidecarBlock[], ambient: Readonly<{
    spaceId: string;
    userId: string;
    currentTime: number;
}>): Readonly<{
    operations: readonly NotionOperation[];
    summary: NotionDiffSummary;
}>;
export declare function renderNotionTreeToMarkdown(tree: NotionTree, mentions?: UserMentions, emailMentions?: EmailMentions, download?: boolean): string;
export declare function lookupNotionUsers(runtime: RuntimeCapabilities, query: string): Promise<readonly JsonObject[]>;
export declare function searchNotion(runtime: RuntimeCapabilities, query: string, options: {
    filters: JsonObject;
    sort: JsonObject;
    limit: number;
    spaceId?: string;
}): Promise<{
    spaceId: string;
    total: number;
    results: {
        created_by: string | undefined;
        last_edited_by: string | undefined;
        id: string;
        title: string;
        url: string;
        excerpt: string;
        created_by_id: string;
        last_edited_by_id: string;
        created_time: number;
        last_edited_time: number;
    }[];
}[]>;
export declare function moveNotionPage(runtime: RuntimeCapabilities, identifier: string, parentIdentifier: string): Promise<{
    url: string;
    parent_url: string;
}>;
export declare function shareNotionWithOrg(runtime: RuntimeCapabilities, identifier: string): Promise<string>;
export declare function fetchNotionDocument(runtime: RuntimeCapabilities, url: string, source: Source): Promise<FetchedDocument>;
export declare function previewNotionDocument(runtime: RuntimeCapabilities, url: string, source: Source, pdfMarkdown: (bytes: Uint8Array) => string | null): Promise<FetchedDocument>;
export declare function downloadNotionDirectory(runtime: RuntimeCapabilities, url: string, source: Source, write: DownloadWriter, _addMarkdown?: AddMarkdown, destination?: string): Promise<DownloadedDocument | null>;
export declare function materializeNotionDocument(runtime: RuntimeCapabilities, document: FetchedDocument, markdownPath: string, previous?: JsonValue): Promise<FetchedDocument>;
export declare function uploadNotionDocument(runtime: RuntimeCapabilities, markdown: string, markdownPath: string, icon?: string): Promise<UploadedDocument>;
export declare function synchronizeNotionDocument(runtime: RuntimeCapabilities, url: string, source: Source, base: JsonValue, markdown: string, markdownPath: string, observeRemote?: (remote: FetchedDocument) => void | Promise<void>, requireConditionalWrite?: boolean, _expectedFile?: string, icon?: string): Promise<SynchronizedDocument>;
export {};
//# sourceMappingURL=notion-sync.d.ts.map