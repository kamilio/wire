import type { JsonObject, JsonValue } from "wire-core";
import type { RuntimeCapabilities } from "wire-core";
export declare const asanaTaskService: Readonly<{
    name: string;
    owner?: string;
    supportsEditorReceipts?: boolean;
    matches(url: URL): boolean;
    parse(url: URL): import("wire-core").Source;
    fetch(input: RuntimeCapabilities, url: string, source: Readonly<{
        [key: string]: JsonValue;
        service: string;
        identifier: string;
        type: import("wire-core").ResourceType;
    }>): Promise<Readonly<{
        title: string;
        markdown: string;
        data: JsonValue;
    }>>;
    materialize?(input: RuntimeCapabilities, document: Readonly<{
        title: string;
        markdown: string;
        data: JsonValue;
    }>, markdownPath: string, previous?: JsonValue): Promise<Readonly<{
        title: string;
        markdown: string;
        data: JsonValue;
    }>>;
    download?(input: RuntimeCapabilities, url: string, source: Readonly<{
        [key: string]: JsonValue;
        service: string;
        identifier: string;
        type: import("wire-core").ResourceType;
    }>, write: import("wire-core").DownloadWriter, addMarkdown?: import("wire-core").AddMarkdown, directory?: string): Promise<import("wire-core").DownloadedDocument | null>;
    mergeDrafts?(base: string, editor: string, shell: string): string;
    synchronize?(input: RuntimeCapabilities, url: string, source: Readonly<{
        [key: string]: JsonValue;
        service: string;
        identifier: string;
        type: import("wire-core").ResourceType;
    }>, base: JsonValue, markdown: string, markdownPath: string, observeRemote?: (remote: Readonly<{
        title: string;
        markdown: string;
        data: JsonValue;
    }>) => void | Promise<void>, requireConditionalWrite?: boolean, expectedFile?: string, icon?: string): Promise<import("wire-core").SynchronizedDocument>;
    upload?(input: RuntimeCapabilities, markdown: string, markdownPath: string, icon?: string): Promise<import("wire-core").UploadedDocument>;
}>;
export declare function showAsanaTask(runtime: RuntimeCapabilities, identifier: string): Promise<Readonly<{
    title: string;
    markdown: `${string}
`;
    data: {
        task: {
            custom_fields?: Readonly<{
                [key: string]: JsonValue;
            }>[];
            body_markdown: string;
        };
        stories: Readonly<{
            [key: string]: JsonValue;
        }>[];
    };
}>>;
export declare function createAsanaTask(runtime: RuntimeCapabilities, project: string, title: string, section: string, body?: string, assignee?: string): Promise<JsonObject>;
export declare function editAsanaTask(runtime: RuntimeCapabilities, task: string, fields: JsonObject): Promise<JsonObject>;
export declare function addAsanaDependency(runtime: RuntimeCapabilities, task: string, dependency: string): Promise<{
    task: string;
    dependency: string;
}>;
export declare function addAsanaComment(runtime: RuntimeCapabilities, task: string, body: string): Promise<JsonObject>;
export declare function editAsanaComment(runtime: RuntimeCapabilities, comment: string, body: string): Promise<JsonObject>;
export declare function deleteAsanaComment(runtime: RuntimeCapabilities, comment: string): Promise<JsonObject>;
//# sourceMappingURL=asana-task.d.ts.map