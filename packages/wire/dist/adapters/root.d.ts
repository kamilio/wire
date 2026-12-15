import type { editCodeSignal, runCodeSignal } from "./codesignal.js";
import { type Group } from "toolcraft";
import { type JsonObject, type FetchedDocument, type InitializedWire, type Resource, type SwitchedWireBackend, type Wire, type WireResult, type WireWatchSession } from "wire-core";
import type { listAsanaProjects, listAsanaTasks, moveAsanaTask, showAsanaProject } from "provider-asana";
import type { moveNotionPage, searchNotion } from "provider-notion";
import type { zoomProvider } from "provider-zoom";
import type { SlackSentMessage } from "provider-slack";
import type { Auth, AuthResult, AuthService } from "../auth.js";
import { type readAgenda } from "./calendar.js";
import { type listDocComments, type changeDocComment } from "./doc-comments.js";
export type WireRoot = Group;
export type TextInputReader = () => Promise<string>;
export type WireRootOptions = Readonly<{
    allowPaste: boolean;
    moveNotionPage?: (url: string, parent: string) => ReturnType<typeof moveNotionPage>;
    searchNotion?: (query: string, options: Parameters<typeof searchNotion>[2]) => ReturnType<typeof searchNotion>;
    codeSignalEdit?: (url: string, path: string, file: string) => ReturnType<typeof editCodeSignal>;
    codeSignalRun?: (url: string) => ReturnType<typeof runCodeSignal>;
    shareNotionWithOrg?: (id: string) => Promise<string>;
    scrapeClaude?: () => Promise<string>;
    listDocComments?: (url: string) => ReturnType<typeof listDocComments>;
    changeDocComment?: (action: Parameters<typeof changeDocComment>[1], url: string, value?: string) => ReturnType<typeof changeDocComment>;
    ashby?: (action: string, arg?: string) => Promise<string>;
    previewDrive?: (url: string) => Promise<string>;
    scrapeDrive?: (url?: string, deleteVerifiedPdfs?: boolean, deleteVerifiedDocx?: boolean) => Promise<string>;
    calendarAgenda?: (date?: string, calendarId?: string) => ReturnType<typeof readAgenda>;
    latticeSync?: (url: string | undefined, file?: string) => Promise<string>;
    latticeRequests?: (url: string) => Promise<string>;
    latticeTemplate?: (url: string) => Promise<string>;
    latticeFill?: (url: string, file: string) => Promise<string>;
    scrapeZoom?: () => ReturnType<typeof zoomProvider.scrape>;
}>;
type WireRenderer<T> = Readonly<{
    json(value: T): unknown;
    markdown(value: T): string;
    rich(value: T, primitives: any): void;
}>;
type WirePresentation = Readonly<{
    init: WireRenderer<InitializedWire>;
    switchBackend: WireRenderer<SwitchedWireBackend>;
    attach: WireRenderer<WireResult>;
    view: WireRenderer<FetchedDocument>;
    sync: WireRenderer<WireResult>;
    download: WireRenderer<WireResult>;
    detach: WireRenderer<WireResult>;
    watch: WireRenderer<WireWatchSession>;
    open: WireRenderer<Resource>;
    syncAll: WireRenderer<readonly WireResult[]>;
    authStatus: WireRenderer<AuthResult>;
    authLogout: WireRenderer<{
        readonly service: AuthService;
        readonly deleted: true;
    }>;
}>;
export declare const wirePresentation: WirePresentation;
type AsanaExplorer = {
    api?(method: string, path: string, data?: JsonObject): Promise<JsonObject>;
    lookup?(query: string): Promise<readonly JsonObject[]>;
    projects(): ReturnType<typeof listAsanaProjects>;
    project(project: string): ReturnType<typeof showAsanaProject>;
    tasks(project: string): ReturnType<typeof listAsanaTasks>;
    show(task: string): Promise<FetchedDocument>;
    writes?: {
        depend?(task: string, dependency: string): Promise<{
            task: string;
            dependency: string;
        }>;
        create?(project: string, title: string, section: string, body?: string, assignee?: string): Promise<JsonObject>;
        move(task: string, project: string, section: string): ReturnType<typeof moveAsanaTask>;
        edit(task: string, fields: JsonObject): Promise<JsonObject>;
        comment(task: string, body: string): Promise<JsonObject>;
        editComment(comment: string, body: string): Promise<JsonObject>;
        deleteComment(comment: string): Promise<JsonObject>;
    };
};
export declare function createRoot(wire: Wire, currentDirectory: string, auth?: Auth, readInput?: TextInputReader, options?: WireRootOptions, sendSlack?: (destination: string, markdown: string) => Promise<SlackSentMessage>, lookupSlack?: (query: string) => Promise<readonly JsonObject[]>, editSlack?: (url: string, markdown: string) => Promise<SlackSentMessage>, lookupNotion?: (query: string) => Promise<readonly JsonObject[]>, asana?: AsanaExplorer, latticeRoot?: () => Promise<string>): WireRoot;
export {};
//# sourceMappingURL=root.d.ts.map