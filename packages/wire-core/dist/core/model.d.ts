export type ResourceType = "document" | "email-thread" | "form" | "message-thread" | "presentation" | "project" | "spreadsheet" | "task" | "transcript";
export type JsonPrimitive = boolean | null | number | string;
export type JsonObject = Readonly<{
    [key: string]: JsonValue;
}>;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
export type Identifier = Readonly<{
    service: string;
    identifier: string;
}>;
export type FilesystemLink = Readonly<{
    path: string;
    role: string;
    data: JsonObject;
}>;
export type ResourceData = Readonly<{
    namespace: string;
    key: string;
    value: JsonValue;
}>;
export type Relationship = Readonly<{
    target_id: string;
    type: string;
    data: JsonObject;
}>;
export type Resource = Readonly<{
    id: string;
    type: ResourceType;
    identifiers: readonly Identifier[];
    urls: readonly string[];
    filesystem_links: readonly FilesystemLink[];
    data: readonly ResourceData[];
    relationships: readonly Relationship[];
}>;
export type Source = Readonly<{
    service: string;
    identifier: string;
    type: ResourceType;
    [key: string]: JsonValue;
}>;
export type FetchedDocument = Readonly<{
    title: string;
    markdown: string;
    data: JsonValue;
}>;
export type SynchronizedDocument = FetchedDocument & Readonly<{
    /** Present when the provider knows whether this synchronization wrote to the remote. */
    wroteRemote?: boolean;
}>;
export type UploadedDocument = FetchedDocument & Readonly<{
    url: string;
}>;
export type DownloadWriter = (path: string, contents: string | Uint8Array) => Promise<void>;
export type AddMarkdown = (path: string, contents: string) => Promise<string>;
export type DownloadedDocument = FetchedDocument & Readonly<{
    path: string;
    error?: string;
}>;
export type Service<FetchInput = never> = Readonly<{
    name: string;
    owner?: string;
    /** An owned Google Docs adapter can verify the exact local file before saving. */
    supportsEditorReceipts?: boolean;
    matches(url: URL): boolean;
    parse(url: URL): Source;
    fetch(input: FetchInput, url: string, source: Source): Promise<FetchedDocument>;
    materialize?(input: FetchInput, document: FetchedDocument, markdownPath: string, previous?: JsonValue): Promise<FetchedDocument>;
    download?(input: FetchInput, url: string, source: Source, write: DownloadWriter, addMarkdown?: AddMarkdown, directory?: string): Promise<DownloadedDocument | null>;
    /** Pure combination of local drafts. A thrown error leaves both saved sides for resolution. */
    mergeDrafts?(base: string, editor: string, shell: string): string;
    synchronize?(input: FetchInput, url: string, source: Source, base: JsonValue, markdown: string, markdownPath: string, observeRemote?: (remote: FetchedDocument) => void | Promise<void>, requireConditionalWrite?: boolean, expectedFile?: string, icon?: string): Promise<SynchronizedDocument>;
    upload?(input: FetchInput, markdown: string, markdownPath: string, icon?: string): Promise<UploadedDocument>;
}>;
export type ServiceCatalog<FetchInput = never> = readonly Service<FetchInput>[];
export type Registry = Readonly<{
    put(resource: Resource): Promise<Resource>;
    rekey?(previous: Resource, identifier: Identifier): Promise<Resource>;
    get(resourceId: string): Promise<Resource>;
    findByIdentifier(service: string, identifier: string): Promise<Resource>;
    findByUrl(url: string): Promise<Resource>;
    findByPath(path: string): Promise<readonly Resource[]>;
    listResources(): Promise<readonly Resource[]>;
    delete(resourceId: string): Promise<void>;
}>;
//# sourceMappingURL=model.d.ts.map