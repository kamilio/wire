import type { Cookie, ProcessCapability, RuntimeCapabilities } from "wire-core";
type Summary = {
    uuid: string;
    name: string;
    created_at: string;
    updated_at: string;
};
type Message = {
    sender: string;
    text: string;
    content: {
        type: string;
        text?: string;
    }[];
    attachments: {
        file_name: string;
    }[];
    files: {
        file_name: string;
    }[];
};
type Chat = Summary & {
    chat_messages: Message[];
};
export declare function claudeMarkdown(chat: Chat): string;
export declare function claudeSession<T>(process: ProcessCapability, cookies: readonly Cookie[], directory: string, action: (get: <R>(paths: string[]) => Promise<R[]>) => Promise<T>): Promise<T>;
export declare function scrapeClaude(runtime: RuntimeCapabilities, directory: string): Promise<string>;
export {};
//# sourceMappingURL=claude.d.ts.map