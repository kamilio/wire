import type { FetchedDocument, Service, ServiceCatalog, Source, SynchronizedDocument, UploadedDocument } from "./model.js";
export type ServiceProvider<FetchInput> = Readonly<{
    services: readonly Service<FetchInput>[];
}>;
export type ServiceRegistry<FetchInput> = Readonly<{
    use(provider: ServiceProvider<FetchInput>): ServiceRegistry<FetchInput>;
    catalog(): ServiceCatalog<FetchInput>;
}>;
export declare function defineService<FetchInput>(service: Service<FetchInput>): Service<FetchInput>;
export declare function defineServiceCatalog<FetchInput>(services: readonly Service<FetchInput>[]): ServiceCatalog<FetchInput>;
export declare function createServiceRegistry<FetchInput>(): ServiceRegistry<FetchInput>;
export declare function parseSourceUrl<FetchInput>(value: string, catalog: ServiceCatalog<FetchInput>): Source;
export declare function fetchSource<FetchInput>(input: FetchInput, value: string, catalog: ServiceCatalog<FetchInput>): Promise<FetchedDocument>;
export declare function synchronizeSource<FetchInput>(input: FetchInput, value: string, catalog: ServiceCatalog<FetchInput>, base: import("./model.js").JsonValue, markdown: string, markdownPath: string, observeRemote?: (remote: FetchedDocument) => void | Promise<void>, requireConditionalWrite?: boolean, expectedFile?: string, icon?: string): Promise<SynchronizedDocument>;
export declare function uploadSource<FetchInput>(input: FetchInput, catalog: ServiceCatalog<FetchInput>, markdown: string, markdownPath: string, icon?: string): Promise<UploadedDocument>;
/** Concurrent changes that the provider cannot combine without a user decision. */
export declare class WireMergeConflict extends Error {
}
//# sourceMappingURL=source.d.ts.map