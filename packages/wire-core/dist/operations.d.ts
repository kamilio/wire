import { withHistoryLock, type HistoryDiff, type HistoryEntry, type HistoryStatus } from "./storage/history.js";
import type { FetchedDocument, Resource, ServiceCatalog, Source } from "./core/model.js";
import type { InitializedWire, SwitchedWireBackend, WatchCapability, WireBackend, WireWatchConfig, WireWorkspace } from "./ports.js";
export type { WireWorkspace } from "./ports.js";
export type WireFilesystem = Readonly<{
    exists(path: string): Promise<boolean>;
    isFile(path: string): Promise<boolean>;
    readText(path: string): Promise<string>;
    writeText(path: string, contents: string): Promise<void>;
    createText?(path: string, contents: string): Promise<boolean>;
    writeBytes?(path: string, contents: Uint8Array): Promise<void>;
}>;
export type WireDependencies<FetchInput> = Readonly<{
    home: string;
    fetchInput: FetchInput;
    catalog: ServiceCatalog<FetchInput>;
    filesystem: WireFilesystem;
    workspace: WireWorkspace;
    initialization: Readonly<{
        backend: WireBackend;
        registryPath: string;
    }>;
    watch?: WatchCapability;
    now(): Date;
    open(path: string): Promise<void>;
}>;
export type WireAction = "attached" | "downloaded" | "uploaded" | "synced" | "detached" | "failed";
export type WireResult = Readonly<{
    resource: Resource;
    path: string;
    markdown: string;
    summary: Readonly<{
        action: WireAction;
        added: number;
        removed: number;
        modified: number;
        remote: string;
        local: string;
        error?: string;
    }>;
}>;
export type WireWatchSession = Readonly<{
    resource: Resource;
    path: string;
    mode: WireWatchConfig["mode"];
    debounceMs: number;
    pollMs: number;
    closed: Promise<void>;
    close(): void;
}>;
export type WireWatchSyncCommand = "sync" | "download";
export type WireWatchSyncHook = (command: WireWatchSyncCommand, result: WireResult) => Promise<WireResult>;
export declare const wireWatchHooks: unique symbol;
export type Wire = Readonly<{
    attach(url: string, path: string, editorReceipts?: boolean): Promise<WireResult>;
    adopt(url: string, existingFilePath: string, editorReceipts?: boolean): Promise<WireResult>;
    historyStatus(value: string, path: string): Promise<HistoryStatus>;
    historyLog(value: string, path: string, diff?: (from: string, to: string, before: string, after: string) => Promise<string>): Promise<readonly (HistoryEntry & {
        patch?: string;
    })[]>;
    historyDiff(value: string, path: string, from?: string, to?: string): Promise<HistoryDiff>;
    resolveConflict(value: string, path: string, choice: "local" | "remote" | "working" | "editor" | "shell"): Promise<HistoryStatus>;
    checkpoint(value: string, path: string, expected: string, markdown: string, token: string): Promise<HistoryStatus>;
    create(url: string, path: string): Promise<WireResult>;
    view(url: string): Promise<FetchedDocument>;
    downloadSource(url: string, path: string): Promise<WireResult>;
    sync(value: string, path: string, shareOrg?: (id: string) => Promise<string>, icon?: string): Promise<WireResult>;
    download(value: string, path: string): Promise<WireResult>;
    detach(value: string, path: string): Promise<WireResult>;
    unlink(value: string, path: string): Promise<WireResult>;
    watch(value: string, path: string): Promise<WireWatchSession>;
    openResource(value: string, path: string): Promise<Resource>;
    syncAll(path: string): Promise<readonly WireResult[]>;
    listResources(path: string): Promise<readonly Resource[]>;
    showResource(value: string, path: string): Promise<Resource>;
    init(path: string, backend: WireBackend, registryPath: string): Promise<InitializedWire>;
    switchBackend(path: string): Promise<SwitchedWireBackend>;
}>;
export { withHistoryLock };
export declare const sourceLock: (source: Source) => string;
export declare function composeWire<FetchInput>(dependencies: WireDependencies<FetchInput>): Wire;
//# sourceMappingURL=operations.d.ts.map