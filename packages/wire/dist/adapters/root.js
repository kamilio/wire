import { UserError, defineCommand, defineGroup, S } from "toolcraft";
import { defaultWireBackend, registryPathForBackend } from "wire-core";
import { formatAgenda } from "./calendar.js";
import { formatDocComments } from "./doc-comments.js";
const authServices = ["ashby", "asana", "chatgpt", "claude", "codesignal", "gmail", "google-docs", "notion", "slack", "zoom"];
const removedCliCommandNames = Object.freeze({
    create: "Use `wire attach <url>` or `wire <url>`.",
    fetch: "Use `wire download <url>`.",
    link: "Use `wire attach <url>` or `wire <url>`.",
    unlink: "Use `wire detach <resource>`.",
    view: "Use `wire preview <url>`.",
});
function wireTitle(resource) {
    return resource.data.find((item) => item.namespace === "wire" && item.key === "title").value;
}
function wireSyncedAt(resource) {
    return resource.data.find((item) => item.namespace === "wire" && item.key === "synced_at").value;
}
function primaryFilesystemLink(resource) {
    return resource.filesystem_links.find((link) => link.role === "primary");
}
function lineText(value) {
    return value.replace(/[\t\r\n]+/g, " ").trim();
}
function formatOpenedResource(resource) {
    return [
        `opened  ${lineText(wireTitle(resource))}`,
        `remote: ${lineText(resource.urls[0])}`,
        `local:  ${lineText(primaryFilesystemLink(resource).path)}`,
        `id:     ${lineText(resource.id)}`,
    ].join("\n");
}
function resourceJson(resource) {
    const path = primaryFilesystemLink(resource).path;
    return { resource_id: resource.id, title: wireTitle(resource), type: resource.type, remote: resource.urls[0], local: path, path, synced_at: wireSyncedAt(resource) };
}
function render(markdown) {
    return {
        json: (value) => value,
        markdown,
        rich: (value, primitives) => primitives.logger.message(markdown(value), ""),
    };
}
function richText(message, primitives) {
    primitives.logger.message(message, "");
}
function formatWireCounts(result) {
    return `+${result.summary.added} ~${result.summary.modified} -${result.summary.removed}`;
}
function formatWireCountsRich(result, primitives) {
    const theme = primitives.getTheme();
    return [
        theme.success(`+${result.summary.added}`),
        theme.warning(`~${result.summary.modified}`),
        theme.error(`-${result.summary.removed}`),
    ].join(" ");
}
function formatWireResult(result) {
    const local = lineText(primaryFilesystemLink(result.resource).path);
    const remote = lineText(result.summary.remote);
    const titleText = lineText(wireTitle(result.resource));
    if (result.summary.action === "failed")
        return [`failed  ${titleText}`, `local:  ${local}`, formatMultilineField("error", result.summary.error)].join("\n");
    const changed = result.summary.action !== "detached" && (result.summary.added !== 0 || result.summary.modified !== 0 || result.summary.removed !== 0);
    const title = changed ? `${result.summary.action}  ${formatWireCounts(result)}  ${titleText}` : `${result.summary.action}  ${titleText}`;
    return [title, ...(result.summary.action === "uploaded" ? [`remote: ${remote}`] : []), `local:  ${local}`].join("\n");
}
function formatWireResultRich(result, primitives) {
    const local = lineText(primaryFilesystemLink(result.resource).path);
    const remote = lineText(result.summary.remote);
    const titleText = lineText(wireTitle(result.resource));
    if (result.summary.action === "failed")
        return [`failed  ${titleText}`, `local:  ${local}`, formatMultilineField("error", result.summary.error)].join("\n");
    const changed = result.summary.action !== "detached" && (result.summary.added !== 0 || result.summary.modified !== 0 || result.summary.removed !== 0);
    const title = changed ? `${result.summary.action}  ${formatWireCountsRich(result, primitives)}  ${titleText}` : `${result.summary.action}  ${titleText}`;
    return [title, ...(result.summary.action === "uploaded" ? [`remote: ${remote}`] : []), `local:  ${local}`].join("\n");
}
function formatMultilineField(label, value) {
    const lines = value.split(/\r\n|\n|\r/).map(lineText);
    return [`${label}:  ${lines[0]}`, ...lines.slice(1).map((line) => `${" ".repeat(label.length + 3)}${line}`)].join("\n");
}
function wireResultJson(result) {
    const local = primaryFilesystemLink(result.resource).path;
    return {
        resource_id: result.resource.id,
        title: wireTitle(result.resource),
        action: result.summary.action,
        added: result.summary.added,
        modified: result.summary.modified,
        removed: result.summary.removed,
        remote: result.summary.remote,
        local,
        path: result.path,
        ...(result.summary.error === undefined ? {} : { error: result.summary.error }),
    };
}
function changedWireResult(result) {
    return result.summary.action !== "synced" || result.summary.added !== 0 || result.summary.modified !== 0 || result.summary.removed !== 0;
}
function formatWireResults(results) {
    if (results.length === 0)
        return "no resources";
    const changed = results.filter(changedWireResult);
    const checked = `checked: ${results.length}`;
    return changed.length === 0 ? `no changes\n${checked}` : `${changed.map(formatWireResult).join("\n\n")}\n\n${checked}`;
}
function formatWireResultsRich(results, primitives) {
    if (results.length === 0)
        return "no resources";
    const changed = results.filter(changedWireResult);
    const checked = `checked: ${results.length}`;
    return changed.length === 0 ? `no changes\n${checked}` : `${changed.map((result) => formatWireResultRich(result, primitives)).join("\n\n")}\n\n${checked}`;
}
function formatWatchSession(value) {
    return [`watching ${lineText(wireTitle(value.resource))}`, `local:  ${lineText(primaryFilesystemLink(value.resource).path)}`, `mode:   ${lineText(value.mode)}`, `timing: debounce ${value.debounceMs}ms, poll ${value.pollMs}ms`, "stop:   Ctrl-C"].join("\n");
}
function formatSwitchedBackend(value) {
    return [`registry switched`, `backend:   ${lineText(value.from)} -> ${lineText(value.to)}`, `resources: ${value.resources}`, `from:      ${lineText(value.fromPath)}`, `to:        ${lineText(value.toPath)}`].join("\n");
}
function formatInitializedWire(value) {
    const prefix = `${value.root}/`;
    const registry = value.path.startsWith(prefix) ? value.path.slice(prefix.length) : value.path;
    const lines = [`${value.created ? "workspace created" : "workspace ready"}`, `root:    ${lineText(value.root)}`, `backend: ${lineText(value.backend)}`, `registry: ${lineText(registry)}`];
    if (value.created)
        lines.push("attach:  wire <url>");
    return lines.join("\n");
}
function watchSessionJson(value) {
    value.close();
    throw new UserError("wire watch --json is not supported. Use markdown output for watch.");
}
function wireUserErrorMessage(message) {
    return /^Unsupported source URL: /.test(message)
        || message === "--icon is only supported for Notion pages"
        || message === "--icon is only supported for Notion page blocks"
        || /^Wire workspace already initialized with (sqlite|files) registry at .+\. Existing registries are not overwritten\.$/.test(message)
        || /^Resource path is not registered: /.test(message)
        || /^Resource (path |identifier |URL )?not found: /.test(message)
        || /^Ambiguous resource path /.test(message)
        || /^(Unresolved Wire conflict|Working file changed since the conflict|Stale shell edit|No saved conflict|Unknown document revision|No saved (?:base|local|remote) revision|Linked Markdown is missing|Another Wire operation owns this document|Local file changed during (?:sync|detach)|This registry does not provide durable document history|This provider cannot conditionally publish|Resolve and sync the Wire draft before detaching|Notion cannot condition a save|Google Sheets cannot condition a save)/.test(message)
        || /^((?:Invalid|Missing|Orphaned) Wire editor receipt|Editor receipts require|An older editor buffer|Document already has a different sync owner)/.test(message)
        || /^(Configured Wire registry is missing|Wire storage is busy|Wire switch destination already exists)/.test(message)
        || /^Wire history and tracked Markdown must be on the same filesystem/.test(message)
        || /^Login not saved$/.test(message)
        || /authentication (is missing|is missing or expired|failed|expired).*Run `wire (ashby|asana|chatgpt|codesignal|gmail|google-docs|notion|slack|zoom) login`/i.test(message)
        || /^Asana API /.test(message)
        || /^(GET|POST|PUT|DELETE) \/.* failed: \d+ /.test(message)
        || /^(Invalid Asana project heading|Asana section appears|Asana milestone appears|Asana task appears|Asana subtask appears|Unsupported Asana Markdown|Duplicate Asana identity|Missing Asana project heading|Asana project identity changed|Unknown Asana identity|Conflicting Asana edits)/.test(message)
        || /^Zoom Hub rate limited; retry after /.test(message)
        || /^ChatGPT conversation download failed\. Run `wire chatgpt login`\./.test(message)
        || /^Gmail API .+ failed: HTTP \d+ /.test(message)
        || /^Slack API [\w.]+ failed: /.test(message)
        || /^Zoom Hub (.+ failed: HTTP \d+|file .+ was not returned by batch_get)/.test(message)
        || /^(Markdown document requires a first heading|Markdown and Notion changed since last sync|lossless Markdown headings deeper than level 3 are not supported)$/.test(message)
        || /^Indented Notion Markdown block has no parent at indent \d+$/.test(message)
        || /^POST [A-Za-z0-9]+ failed: \d+ /.test(message)
        || /^Google (Docs|Sheets|Slides) changed remotely and locally\./.test(message)
        || /^Google Docs (uploads require|saved snapshot predates|OAuth |block |read rate limited|changed before|export (?:did not include|returned an unexpected))/.test(message)
        || /^Google Drive comment check failed: HTTP/.test(message)
        || /^Google Docs (?:Markdown|Word) export failed: OAuth access denied/.test(message)
        || /^Google Docs local edit cannot be mapped to the live document text$/.test(message)
        || /^Google Docs sync cannot upload formatting-only Markdown edits$/.test(message)
        || /^Google Docs sync cannot preserve formatting in edited text$/.test(message)
        || /^Google Slides sync is download-only\./.test(message)
        || /^Google Forms sync is download-only\./.test(message)
        || /^Google Forms API is disabled\. Enable it at /.test(message)
        || /^Google Forms API token is missing required scopes\./.test(message)
        || /^Google Forms API authentication is missing or expired\./.test(message)
        || /^Google Forms API .+ failed: HTTP \d+/.test(message)
        || /^Google (Docs|Sheets) editor did not include save metadata$/.test(message)
        || /^Google (Docs Markdown|Sheets CSV|Slides PPTX) export (did not include a filename|failed: HTTP \d+)$/.test(message)
        || /^Google (Docs|Sheets) save (failed: |verification failed$)/.test(message)
        || /^Google sync base must /.test(message)
        || /^Google Sheets sync base /.test(message)
        || /^Google Sheets sync cannot upload formula-like cell text at row \d+, column \d+\nPrefix it with an apostrophe or rewrite it as plain text before syncing\.$/.test(message)
        || /^Google Sheets sync requires fenced CSV to end with ```$/.test(message)
        || /^Google Sheets sync requires a Markdown table/.test(message)
        || /^Google Sheets sync requires every Markdown table row to have the same number of cells$/.test(message)
        || /^Google Sheets sync requires every Markdown table row to have \d+ cells: line \d+ has \d+$/.test(message);
}
function wireUserErrorDisplayMessage(message) {
    const unsupportedSource = /^Unsupported source URL: ([\s\S]+)$/.exec(message);
    if (unsupportedSource !== null)
        return `unsupported source\nurl: ${lineText(unsupportedSource[1])}\nsupported: Asana, ChatGPT, Gmail, Google Docs/Sheets/Slides/Forms, Notion, Slack, Zoom`;
    const existingWorkspace = /^Wire workspace already initialized with (sqlite|files) registry at ([\s\S]+)\. Existing registries are not overwritten\.$/.exec(message);
    if (existingWorkspace !== null)
        return `workspace already initialized\nbackend: ${existingWorkspace[1]}\nregistry: ${lineText(existingWorkspace[2])}\nkept: existing registry`;
    const authentication = /authentication (is missing or expired|is missing|failed|expired).*Run `wire (ashby|asana|chatgpt|codesignal|gmail|google-docs|notion|slack|zoom) login`/i.exec(message);
    if (authentication !== null)
        return `login required\nservice: ${serviceTitle(authentication[2])}\nrun: wire ${authentication[2]} login`;
    const asanaApi = /^Asana API ([^\s]+) failed: HTTP (\d+)(?: ([\s\S]+))?$/.exec(message);
    if (asanaApi !== null)
        return `api failed\nservice: Asana\nrequest: ${lineText(asanaApi[1])}\nstatus: HTTP ${asanaApi[2]}${asanaApi[3] === undefined ? "" : `\ndetail: ${lineText(asanaApi[3])}`}`;
    const httpApi = /^(GET|POST|PUT|DELETE) (\/[^\s]*) failed: (\d+)(?: ([\s\S]+))?$/.exec(message);
    if (httpApi !== null)
        return `api failed\nservice: Asana\nrequest: ${httpApi[1]} ${lineText(httpApi[2])}\nstatus: HTTP ${httpApi[3]}${httpApi[4] === undefined ? "" : `\ndetail: ${lineText(httpApi[4])}`}`;
    const gmailApi = /^Gmail API ([\s\S]+?) failed: HTTP (\d+)(?: ([\s\S]+))?$/.exec(message);
    if (gmailApi !== null)
        return `api failed\nservice: Gmail\noperation: ${lineText(gmailApi[1])}\nstatus: HTTP ${gmailApi[2]}${gmailApi[3] === undefined ? "" : `\ndetail: ${lineText(gmailApi[3])}`}`;
    const slackApi = /^Slack API ([\w.]+) failed: ([\s\S]+)$/.exec(message);
    if (slackApi !== null)
        return `api failed\nservice: Slack\nmethod: ${lineText(slackApi[1])}\ndetail: ${lineText(slackApi[2])}`;
    const zoomApi = /^Zoom Hub ([\s\S]+?) failed: HTTP (\d+)(?: ([\s\S]+))?$/.exec(message);
    if (zoomApi !== null)
        return `api failed\nservice: Zoom\noperation: ${lineText(zoomApi[1])}\nstatus: HTTP ${zoomApi[2]}${zoomApi[3] === undefined ? "" : `\ndetail: ${lineText(zoomApi[3])}`}`;
    const zoomMissingFile = /^Zoom Hub file ([\s\S]+) was not returned by batch_get$/.exec(message);
    if (zoomMissingFile !== null)
        return `file missing\nservice: Zoom\nfile: ${lineText(zoomMissingFile[1])}\noperation: batch_get`;
    const notionApi = /^POST ([A-Za-z0-9]+) failed: (\d+)(?: ([\s\S]+))?$/.exec(message);
    if (notionApi !== null)
        return `api failed\nservice: Notion\nrequest: POST ${lineText(notionApi[1])}\nstatus: HTTP ${notionApi[2]}${notionApi[3] === undefined ? "" : `\ndetail: ${lineText(notionApi[3])}`}`;
    const unsupportedAsanaMarkdown = /^Unsupported Asana Markdown at line (\d+): ([\s\S]+)$/.exec(message);
    if (unsupportedAsanaMarkdown !== null)
        return `local markdown invalid\nservice: Asana\nline: ${unsupportedAsanaMarkdown[1]}\ndetail: ${lineText(unsupportedAsanaMarkdown[2])}`;
    const unknownAsanaIdentity = /^Unknown Asana identity ([^\s.]+)\. New entries must not include a URL\.$/.exec(message);
    if (unknownAsanaIdentity !== null)
        return `unknown identity\nservice: Asana\nidentity: ${lineText(unknownAsanaIdentity[1])}\nresolve: remove URL from new entries`;
    const conflictingAsanaEdits = /^Conflicting Asana edits: ([\s\S]+)$/.exec(message);
    if (conflictingAsanaEdits !== null)
        return `sync conflict\nservice: Asana\nfield: ${lineText(conflictingAsanaEdits[1])}\nresolve: edit Asana or local Markdown, then sync again`;
    const notionMissingHeading = /^Markdown document requires a first heading$/.exec(message);
    if (notionMissingHeading !== null)
        return "local markdown invalid\nservice: Notion\ndetail: missing first heading";
    const notionConflict = /^Markdown and Notion changed since last sync$/.exec(message);
    if (notionConflict !== null)
        return "sync conflict\nservice: Notion\nresolve: edit Notion or local Markdown, then sync again";
    const notionHeadingDepth = /^lossless Markdown headings deeper than level 3 are not supported$/.exec(message);
    if (notionHeadingDepth !== null)
        return "local markdown invalid\nservice: Notion\ndetail: headings deeper than level 3 are not supported";
    const notionIndentedBlock = /^Indented Notion Markdown block has no parent at indent (\d+)$/.exec(message);
    if (notionIndentedBlock !== null)
        return `local markdown invalid\nservice: Notion\nindent: ${notionIndentedBlock[1]}\ndetail: indented block has no parent`;
    const chatgptDownload = /^ChatGPT conversation download failed\. Run `wire chatgpt login`\.([\s\S]*)$/.exec(message);
    if (chatgptDownload !== null)
        return `download failed\nservice: ChatGPT\nlogin: wire chatgpt login\ndetail: ${lineText(chatgptDownload[1])}`;
    const googleExportMissingFilename = /^Google (Docs Markdown|Sheets CSV|Slides PPTX) export did not include a filename$/.exec(message);
    if (googleExportMissingFilename !== null)
        return `export failed\nservice: Google Docs/Sheets/Slides\nsource: Google ${googleExportMissingFilename[1]}\ndetail: missing filename`;
    const googleExportHttp = /^Google (Docs Markdown|Sheets CSV|Slides PPTX) export failed: HTTP (\d+)(?: ([\s\S]+))?$/.exec(message);
    if (googleExportHttp !== null)
        return `export failed\nservice: Google Docs/Sheets/Slides\nsource: Google ${googleExportHttp[1]}\nstatus: HTTP ${googleExportHttp[2]}${googleExportHttp[3] === undefined ? "" : `\ndetail: ${lineText(googleExportHttp[3])}`}`;
    const googleEditorMetadata = /^Google (Docs|Sheets) editor did not include save metadata$/.exec(message);
    if (googleEditorMetadata !== null)
        return `save metadata missing\nservice: Google Docs/Sheets/Slides\nsource: Google ${googleEditorMetadata[1]} editor`;
    const googleSaveFailed = /^Google (Docs|Sheets) save failed: ([\s\S]+)$/.exec(message);
    if (googleSaveFailed !== null)
        return `save failed\nservice: Google Docs/Sheets/Slides\nsource: Google ${googleSaveFailed[1]}\ndetail: ${lineText(googleSaveFailed[2])}`;
    const googleSaveVerification = /^Google (Docs|Sheets) save verification failed$/.exec(message);
    if (googleSaveVerification !== null)
        return `save verification failed\nservice: Google Docs/Sheets/Slides\nsource: Google ${googleSaveVerification[1]}`;
    const googleConflict = /^Google (Docs|Sheets|Slides) changed remotely and locally\.(?: Local Markdown (lines?) (\d+(?:-\d+)?(?: \(start of block\))?)\.)? Resolve the conflict in Google (Docs|Sheets|Slides) or the local Markdown file before syncing again\.$/.exec(message);
    if (googleConflict !== null)
        return `sync conflict\nservice: Google Docs/Sheets/Slides\nsource: Google ${googleConflict[1]}${googleConflict[2] ? `\nlocal Markdown ${googleConflict[2]}: ${googleConflict[3]}` : ""}\nresolve: edit Google ${googleConflict[4]} or local Markdown, then sync again`;
    const googleDocsMapping = /^Google Docs local edit cannot be mapped to the live document text$/.exec(message);
    if (googleDocsMapping !== null)
        return "local edit not mappable\nservice: Google Docs/Sheets/Slides\nsource: Google Docs\nresolve: edit Google Docs or simplify local Markdown";
    const googleFormattingOnly = /^Google Docs sync cannot upload formatting-only Markdown edits$/.exec(message);
    if (googleFormattingOnly !== null)
        return "local edit not uploadable\nservice: Google Docs/Sheets/Slides\nsource: Google Docs\ndetail: formatting-only Markdown edit";
    const googleFormattingSpan = /^Google Docs sync cannot preserve formatting in edited text$/.exec(message);
    if (googleFormattingSpan !== null)
        return "local edit not uploadable\nservice: Google Docs/Sheets/Slides\nsource: Google Docs\ndetail: edited text contains formatting";
    const googleSlidesDownloadOnly = /^Google Slides sync is download-only\. Revert local edits or use `wire download <url>` for a fresh copy\.$/.exec(message);
    if (googleSlidesDownloadOnly !== null)
        return "local edit not uploadable\nservice: Google Docs/Sheets/Slides\nsource: Google Slides\ndetail: download-only";
    const googleFormsDownloadOnly = /^Google Forms sync is download-only\. Revert local edits or use `wire download <url>` for a fresh copy\.$/.exec(message);
    if (googleFormsDownloadOnly !== null)
        return "local edit not uploadable\nservice: Google Forms\ndetail: download-only";
    const googleFormsDisabled = /^Google Forms API is disabled\. Enable it at ([^\s]+) then retry\.$/.exec(message);
    if (googleFormsDisabled !== null)
        return `api disabled\nservice: Google Forms\nenable: ${lineText(googleFormsDisabled[1])}\nretry: wire <form-url>`;
    const googleFormsScopes = /^Google Forms API token is missing required scopes\. Regenerate GOOGLE_FORMS_TOKEN_FILE with forms\.body and forms\.responses\.readonly scopes\.$/.exec(message);
    if (googleFormsScopes !== null)
        return "login invalid\nservice: Google Forms\ntoken: GOOGLE_FORMS_TOKEN_FILE\nscopes: forms.body, forms.responses.readonly";
    const googleFormsAuth = /^Google Forms API authentication is missing or expired\. Set GOOGLE_FORMS_TOKEN_FILE to an OAuth token with Forms scopes, then retry\.$/.exec(message);
    if (googleFormsAuth !== null)
        return "login required\nservice: Google Forms\ntoken: GOOGLE_FORMS_TOKEN_FILE\nscopes: forms.body, forms.responses.readonly";
    const googleFormsApi = /^Google Forms API ([\s\S]+?) failed: HTTP (\d+)(?: ([\s\S]+))?$/.exec(message);
    if (googleFormsApi !== null)
        return `api failed\nservice: Google Forms\noperation: ${lineText(googleFormsApi[1])}\nstatus: HTTP ${googleFormsApi[2]}${googleFormsApi[3] === undefined ? "" : `\ndetail: ${lineText(googleFormsApi[3])}`}`;
    const googleSyncBase = /^Google sync base must ([\s\S]+)$/.exec(message);
    if (googleSyncBase !== null)
        return `sync base invalid\nservice: Google Docs/Sheets/Slides\ndetail: must ${lineText(googleSyncBase[1])}`;
    const googleSheetsSyncBase = /^Google Sheets sync base ([\s\S]+)$/.exec(message);
    if (googleSheetsSyncBase !== null)
        return `sync base invalid\nservice: Google Docs/Sheets/Slides\nsource: Google Sheets\ndetail: ${lineText(googleSheetsSyncBase[1])}`;
    const googleSheetsFormulaCell = /^Google Sheets sync cannot upload formula-like cell text at row (\d+), column (\d+)\nPrefix it with an apostrophe or rewrite it as plain text before syncing\.$/.exec(message);
    if (googleSheetsFormulaCell !== null)
        return `formula-like cell blocked\nservice: Google Docs/Sheets/Slides\nsource: Google Sheets\ncell: row ${googleSheetsFormulaCell[1]}, column ${googleSheetsFormulaCell[2]}\nresolve: prefix with an apostrophe or rewrite as plain text`;
    if (message === "Google Sheets sync requires fenced CSV to end with ```")
        return "local CSV invalid\nservice: Google Docs/Sheets/Slides\nsource: Google Sheets\ndetail: fenced CSV must end with ```";
    const googleSheetsTable = /^Google Sheets sync requires (a Markdown table(?: separator row)?|every Markdown table row to have the same number of cells|every Markdown table row to have \d+ cells: line \d+ has \d+)$/.exec(message);
    if (googleSheetsTable !== null)
        return `local table invalid\nservice: Google Docs/Sheets/Slides\nsource: Google Sheets\ndetail: requires ${lineText(googleSheetsTable[1])}`;
    const missingPath = /^Resource path (not found|is not registered): ([\s\S]+)$/.exec(message);
    if (missingPath !== null)
        return `${missingPath[1] === "not found" ? "resource not found" : "resource not registered"}\npath: ${lineText(missingPath[2])}`;
    const missingResource = /^Resource (identifier |URL )?not found: ([\s\S]+)$/.exec(message);
    if (missingResource !== null)
        return `resource not found\n${missingResource[1] === "URL " ? "url" : missingResource[1] === "identifier " ? "identifier" : "id"}: ${lineText(missingResource[2])}`;
    const ambiguousPath = /^Ambiguous resource path ([\s\S]+?): ([\s\S]+)\. Use a resource id or URL\.$/.exec(message);
    if (ambiguousPath !== null)
        return `ambiguous resource\npath: ${lineText(ambiguousPath[1])}\nmatches: ${lineText(ambiguousPath[2])}\nuse: resource id or URL`;
    return message;
}
function thrownMessage(error) {
    if (error instanceof Error)
        return error.message;
    if (typeof error === "object" && error !== null && "message" in error && typeof error["message"] === "string")
        return error["message"];
    if (typeof error === "object" && error !== null)
        return JSON.stringify(error);
    return String(error);
}
function userFacing(operation) {
    return Promise.resolve().then(operation).catch((error) => {
        if (error instanceof UserError)
            throw error;
        const message = thrownMessage(error);
        if (wireUserErrorMessage(message))
            throw new UserError(wireUserErrorDisplayMessage(message));
        if (!(error instanceof Error))
            throw new Error(message);
        throw error;
    });
}
function serviceTitle(service) {
    return {
        ashby: "Ashby",
        asana: "Asana",
        chatgpt: "ChatGPT",
        claude: "Claude",
        codesignal: "CodeSignal",
        gmail: "Gmail",
        "google-docs": "Google Docs/Sheets/Slides",
        notion: "Notion",
        slack: "Slack",
        zoom: "Zoom",
    }[service];
}
function formatIdentityField(value) {
    if (Array.isArray(value))
        return value.map((item) => formatIdentityField(item)).join(", ");
    if (typeof value === "object" && value !== null)
        return lineText(JSON.stringify(value));
    return lineText(String(value));
}
function formatIdentityFields(identity) {
    const entries = Object.entries(identity).map(([name, field]) => [lineText(name), field]);
    if (entries.length === 0)
        return "";
    const width = Math.max(...entries.map(([name]) => name.length));
    return entries.map(([name, field]) => `${name}: ${" ".repeat(width - name.length)}${formatIdentityField(field)}`).join("\n");
}
function formatAuthStatus(value) {
    const identity = value.identity;
    if (identity["saved"] === true)
        return `${serviceTitle(value.service)} login saved`;
    if (value.service === "asana" && identity["name"] !== undefined && identity["email"] !== undefined && identity["gid"] !== undefined)
        return `${serviceTitle(value.service)} authenticated\nname:   ${formatIdentityField(identity["name"])}\nemail:  ${formatIdentityField(identity["email"])}\nuser:   ${formatIdentityField(identity["gid"])}`;
    if (value.service === "slack" && identity["user"] !== undefined && identity["team"] !== undefined && identity["url"] !== undefined && identity["user_id"] !== undefined && identity["team_id"] !== undefined)
        return `${serviceTitle(value.service)} authenticated\nuser:      ${formatIdentityField(identity["user"])}\nworkspace: ${formatIdentityField(identity["team"])}\nurl:       ${formatIdentityField(identity["url"])}\nuser_id:   ${formatIdentityField(identity["user_id"])}\nteam_id:   ${formatIdentityField(identity["team_id"])}`;
    if (value.service === "gmail" && identity["email"] !== undefined)
        return `${serviceTitle(value.service)} authenticated\nemail: ${formatIdentityField(identity["email"])}`;
    if (value.service === "gmail" && identity["emailAddress"] !== undefined && identity["messagesTotal"] !== undefined)
        return `${serviceTitle(value.service)} authenticated\nemail:    ${formatIdentityField(identity["emailAddress"])}\nmessages: ${formatIdentityField(identity["messagesTotal"])}`;
    if (value.service === "google-docs") {
        if (identity["email"] !== undefined)
            return `${serviceTitle(value.service)} authenticated\nemail: ${formatIdentityField(identity["email"])}`;
        if (identity["user"] !== undefined) {
            const user = identity["user"];
            return `${serviceTitle(value.service)} authenticated\nname:          ${formatIdentityField(user["displayName"])}\nemail:         ${formatIdentityField(user["emailAddress"])}\npermission_id: ${formatIdentityField(user["permissionId"])}`;
        }
    }
    if (value.service === "notion" && identity["user_id"] !== undefined && identity["space_id"] !== undefined)
        return `${serviceTitle(value.service)} authenticated\nuser_id:  ${formatIdentityField(identity["user_id"])}\nspace_id: ${formatIdentityField(identity["space_id"])}`;
    if ((value.service === "chatgpt" || value.service === "zoom") && identity["account_id"] !== undefined)
        return `${serviceTitle(value.service)} authenticated\naccount: ${formatIdentityField(identity["account_id"])}`;
    const fields = formatIdentityFields(identity);
    return fields === "" ? `${serviceTitle(value.service)} authenticated` : `${serviceTitle(value.service)} authenticated\n${fields}`;
}
export const wirePresentation = Object.freeze({
    init: render(formatInitializedWire),
    switchBackend: render(formatSwitchedBackend),
    attach: { json: wireResultJson, markdown: formatWireResult, rich: (value, primitives) => richText(formatWireResultRich(value, primitives), primitives) },
    view: render((value) => value.markdown),
    sync: { json: wireResultJson, markdown: formatWireResult, rich: (value, primitives) => richText(formatWireResultRich(value, primitives), primitives) },
    download: { json: wireResultJson, markdown: formatWireResult, rich: (value, primitives) => richText(formatWireResultRich(value, primitives), primitives) },
    detach: { json: wireResultJson, markdown: formatWireResult, rich: (value, primitives) => richText(formatWireResultRich(value, primitives), primitives) },
    watch: {
        json: watchSessionJson,
        markdown: formatWatchSession,
        rich: (value, primitives) => richText(formatWatchSession(value), primitives),
    },
    open: { json: resourceJson, markdown: formatOpenedResource, rich: (value, primitives) => richText(formatOpenedResource(value), primitives) },
    syncAll: { json: (value) => value.map(wireResultJson), markdown: formatWireResults, rich: (value, primitives) => richText(formatWireResultsRich(value, primitives), primitives) },
    authStatus: render(formatAuthStatus),
    authLogout: render((value) => `${serviceTitle(value.service)} logged out`),
});
function authGroup(service, description, loginDescription, auth, readInput, options) {
    const login = async (paste) => {
        if (paste === true && !options.allowPaste)
            throw new UserError("Cookie paste is CLI-only.");
        return paste === true ? auth.pasteCookies(service, await readInput()) : service === "ashby" ? auth.extractAshby() : service === "asana" ? auth.extractAsana() : service === "chatgpt" ? auth.extractChatgpt() : service === "claude" ? auth.extractClaude() : service === "codesignal" ? auth.extractCodeSignal() : service === "gmail" ? auth.extractGmail() : service === "google-docs" ? auth.extractGoogleDocs() : service === "notion" ? auth.extractNotion() : service === "slack" ? auth.extractSlack() : auth.extractZoom();
    };
    const title = serviceTitle(service);
    return defineGroup({ name: service, description, children: [
            defineCommand({ name: "status", description: `Check saved ${title} login.`, params: S.Object({}), handler: () => userFacing(() => auth.status(service)), render: wirePresentation.authStatus }),
            defineCommand({ name: "login", description: loginDescription, params: S.Object({ paste: S.Optional(S.Boolean({ description: "Read cookie text from stdin.", scope: ["cli", "sdk"] })) }), handler: ({ params }) => userFacing(() => login(params.paste)), render: wirePresentation.authStatus }),
            defineCommand({ name: "logout", description: `Delete saved ${title} cookies.`, params: S.Object({}), handler: () => auth.logout(service), render: wirePresentation.authLogout }),
        ] });
}
export function createRoot(wire, currentDirectory, auth, readInput, options = { allowPaste: true }, sendSlack, lookupSlack, editSlack, lookupNotion, asana, latticeRoot) {
    const attachFromCliUrl = (url, editorReceipts) => {
        const removedCommand = removedCliCommandNames[url];
        if (removedCommand !== undefined)
            throw new UserError(`Unknown command: ${url}. ${removedCommand}`);
        if (!/^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(url))
            throw new UserError(`Expected source URL: ${url}`);
        return userFacing(() => wire.attach(url, currentDirectory, editorReceipts));
    };
    const defaultAttach = defineCommand({
        name: "attach",
        description: "Track a source URL as local Markdown. Shorthand: wire <url>.",
        positional: ["url"],
        params: S.Object({ url: S.String({ description: "Supported source URL to attach." }),
            "editor-receipts": S.Optional(S.Boolean({ description: "Google Docs: keep a local Markdown comment identifying the revision each editor buffer saw." })),
        }),
        handler: ({ params }) => attachFromCliUrl(params.url, params["editor-receipts"]),
        render: wirePresentation.attach,
    });
    const comments = S.Optional(S.Boolean({ description: "Show Google Docs comment threads and replies, including resolved threads." }));
    const readComments = async (url) => {
        if (!options.listDocComments)
            throw new UserError("Google Docs comments unavailable.");
        return options.listDocComments(url);
    };
    const commentText = (v) => v.comments ? "\n\n" + formatDocComments(v.comments) : "";
    const preview = defineCommand({
        name: "preview",
        description: "Preview a source URL without writing files.",
        positional: ["url"],
        params: S.Object({ url: S.String({ description: "Supported source URL to preview." }), comments }),
        handler: ({ params }) => userFacing(async () => {
            const threads = params.comments ? await readComments(params.url) : undefined;
            const doc = await wire.view(params.url);
            return threads ? { ...doc, comments: threads } : doc;
        }),
        render: render((v) => v.markdown + commentText(v)),
    });
    const sync = (notion) => defineCommand({
        name: "sync",
        description: notion ? "Sync a tracked resource or upload a new Markdown file to Notion." : "Two-way sync one registered resource.",
        positional: ["resource"],
        params: S.Object({ resource: S.String({ description: "Registered resource URL, resource ID, or Markdown path." }), comments,
            ...(notion && { "share-org": S.Optional(S.Boolean({ description: "After a successful Notion sync or upload, give workspace members view access." })),
                icon: S.Optional(S.String({ description: "Set the Notion page icon to an emoji, image URL, or Notion custom emoji URI." })) }),
        }),
        handler: ({ params }) => userFacing(async () => {
            const threads = params.comments ? await readComments((await wire.showResource(params.resource, currentDirectory)).urls[0]) : undefined;
            if (params["icon"] !== undefined && !params["icon"].trim())
                throw new UserError("--icon requires a non-empty value");
            if (params["share-org"] && !options.shareNotionWithOrg)
                throw new UserError("Notion workspace sharing is unavailable");
            const result = await wire.sync(params.resource, currentDirectory, params["share-org"] ? options.shareNotionWithOrg : undefined, params["icon"]);
            return threads ? { ...result, comments: threads } : result;
        }),
        render: {
            json: (v) => ({ ...wireResultJson(v), ...(v.comments && { comments: v.comments }) }),
            markdown: (v) => formatWireResult(v) + commentText(v),
            rich: (v, p) => richText(formatWireResultRich(v, p) + commentText(v), p),
        },
    });
    const resource = S.String({ description: "Registered resource URL, resource ID, or Markdown path." });
    const historyText = (revisions, theme) => revisions.map(r => {
        const title = `${r.id}  ${r.at}  ${r.kind}`;
        if (!r.patch)
            return title;
        const patch = theme ? r.patch.replace(/^[+-].*$/gm, line => line[0] === "+" ? theme.success(line) : theme.error(line)) : r.patch;
        return title + "\n" + patch;
    }).join("\n") || "No revisions recorded.";
    const historyStatusText = (status) => `${status.path}: ${status.conflict ? "conflict" : status.modified ? "local changes" : "clean"}`;
    const authCommand = (service) => {
        const title = serviceTitle(service);
        const group = authGroup(service, `Manage ${title} login.`, "Capture cookies once; normal commands reuse saved cookies.", auth, readInput, options);
        if (service === "claude" && options.scrapeClaude)
            return defineGroup({ ...group, description: "Archive Claude.ai conversations and manage a separate login.", children: [...group.children,
                    defineCommand({ name: "scrape", description: "Save active and archived conversations from all your Claude chat workspaces into ./claude using your saved Wire login.", scope: ["cli"], params: S.Object({}),
                        handler: () => userFacing(options.scrapeClaude), render: render(v => v),
                    }),
                ] });
        if (service === "codesignal" && options.codeSignalEdit && options.codeSignalRun)
            return defineGroup({ ...group,
                description: "Read, edit, and run live interview code, and manage login.", children: [...group.children,
                    defineCommand({ name: "edit", description: "Replace a file in the current filesystem coding question from a local UTF-8 file.", positional: ["url", "path"],
                        params: S.Object({ url: S.String(), path: S.String(), file: S.String({ description: "Local UTF-8 file containing the replacement code." }) }),
                        handler: ({ params }) => userFacing(() => options.codeSignalEdit(params.url, params.path, params.file)),
                        render: render((v) => "Updated " + v.path),
                    }),
                    defineCommand({ name: "run", description: "Run the current filesystem coding question and return its verdict and output.", positional: ["url"],
                        params: S.Object({ url: S.String() }), handler: ({ params }) => userFacing(() => options.codeSignalRun(params.url)),
                        render: render((v) => ["Verdict: " + v.verdict, v.compilationLog, v.output].filter(Boolean).join("\n")),
                    }),
                ] });
        if (service === "google-docs" && options.changeDocComment) {
            const thread = S.String({ description: "Google Docs thread URL from --comments." });
            return defineGroup({ ...group, children: [...group.children, defineGroup({ name: "comments", description: "Reply to, resolve, or reopen Google Docs threads.", children: ["reply", "resolve", "reopen", "delete-reply"].map(action => defineCommand({
                            name: action, description: { reply: "Reply to a thread.", resolve: "Resolve a thread and print its undo command.",
                                reopen: "Reopen a resolved thread.", "delete-reply": "Delete your own reply by ID." }[action],
                            positional: action === "delete-reply" ? ["thread", "reply"] : ["thread"],
                            params: S.Object({ thread, ...(action === "reply" && { body: S.String({ description: "Reply text." }) }),
                                ...(action === "delete-reply" && { reply: S.String({ description: "Reply ID." }) }) }),
                            handler: ({ params }) => userFacing(() => options.changeDocComment(action, params.thread, params.body ?? params.reply)),
                            render: render((v) => v.message + " " + v.url + (v.undo ? "\nUndo: " + v.undo : "")),
                        })) })] });
        }
        const lookup = service === "slack" ? lookupSlack : service === "notion" ? lookupNotion : service === "asana" ? asana?.lookup : undefined;
        const users = lookup === undefined ? [] : [defineGroup({ name: "users", description: "Find people by email or name.", children: [defineCommand({
                        name: "lookup",
                        description: service === "asana" ? "Find users by partial name or exact email. Returns names, emails, and assignee IDs." : "Look up active users by exact email or name. Email lookup avoids ambiguous names.",
                        positional: ["query"],
                        params: S.Object({ query: S.String({ description: "Email address or name to look up." }) }),
                        handler: ({ params }) => userFacing(() => lookup(params.query)),
                        render: render((results) => results.length === 0 ? "No matching users" : results.map((user) => {
                            if (service === "asana")
                                return `${user["gid"]}  ${user["name"]}  ${user["email"] ?? ""}`;
                            const profile = user["profile"];
                            return service === "slack" ? `${user["id"]}  ${user["real_name"] ?? user["name"]}  ${profile?.["email"] ?? ""}` : `${user["userId"]}  ${user["name"] ?? ""}  ${(user["aliases"] ?? []).join(", ")}`;
                        }).join("\n")),
                    })] })];
        if (service === "notion" && (options.searchNotion || options.moveNotionPage))
            return defineGroup({ ...group, description: "Search and move Notion pages, find people, and manage login.", children: [...group.children, ...users,
                    ...(options.moveNotionPage ? [defineCommand({
                            name: "move", description: "Move a page under another page in the same workspace. Keeps its URL, contents, and explicit permissions. The destination also grants inherited access.", positional: ["url", "parent"],
                            params: S.Object({ url: S.String({ description: "Notion page URL to move." }), parent: S.String({ description: "Destination parent page URL." }) }),
                            handler: ({ params }) => userFacing(() => options.moveNotionPage(params.url, params.parent)),
                            render: render((result) => `Moved ${result.url} under ${result.parent_url}`),
                        })] : []), ...(options.searchNotion ? [defineCommand({
                            name: "search", description: "Search page titles and content with Notion's native matching and ranking. Does not save files.", positional: ["query"],
                            params: S.Object({
                                query: S.String({ description: "Search text. Use an empty string to search by filters alone." }),
                                "created-by": S.Optional(S.Array(S.String(), { description: "Authors: names, exact emails, or Notion user IDs. Repeat for multiple people (OR)." })),
                                "edited-by": S.Optional(S.Array(S.String(), { description: "Editors: names, exact emails, or Notion user IDs. Repeat for multiple people (OR)." })),
                                "title-only": S.Optional(S.Boolean({ description: "Search page titles only." })),
                                in: S.Optional(S.Array(S.String(), { description: "Search within these parent page IDs." })),
                                teamspace: S.Optional(S.Array(S.String(), { description: "Filter by Notion teamspace IDs." })),
                                "created-after": S.Optional(S.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Creation range start, YYYY-MM-DD." })),
                                "created-before": S.Optional(S.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Creation range end, YYYY-MM-DD." })),
                                "edited-after": S.Optional(S.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Last-edited range start, YYYY-MM-DD." })),
                                "edited-before": S.Optional(S.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Last-edited range end, YYYY-MM-DD." })),
                                "content-status": S.Optional(S.Enum(["all_without_archived", "all_with_archived", "verified_only", "archived_only"], { default: "all_without_archived", description: "Notion content status filter." })),
                                sort: S.Optional(S.Enum(["relevance", "lastEdited", "created"], { default: "relevance", description: "Notion sort field." })),
                                direction: S.Optional(S.Enum(["asc", "desc"], { default: "desc", description: "Date sort order. Ignored for relevance." })),
                                limit: S.Optional(S.Number({ jsonType: "integer", minimum: 1, maximum: 100, default: 20, description: "Maximum results per workspace, 1–100." })),
                                space: S.Optional(S.String({ description: "Workspace ID. Searches all accessible workspaces when omitted." })),
                            }),
                            handler: ({ params }) => userFacing(() => {
                                const dateRange = (start, end) => ({
                                    ...(start === undefined ? {} : { starting: { type: "date", start_date: start } }),
                                    ...(end === undefined ? {} : { ending: { type: "date", start_date: end } }),
                                });
                                const field = params.sort ?? "relevance";
                                return options.searchNotion(params.query, {
                                    filters: { createdBy: params["created-by"] ?? [], editedBy: params["edited-by"] ?? [], navigableBlockContentOnly: params["title-only"] ?? false,
                                        ancestors: params.in ?? [], inTeams: params.teamspace ?? [], contentStatusFilter: params["content-status"] ?? "all_without_archived",
                                        createdTime: dateRange(params["created-after"], params["created-before"]), lastEditedTime: dateRange(params["edited-after"], params["edited-before"]),
                                    },
                                    sort: field === "relevance" ? { field } : { field, direction: params.direction ?? "desc" },
                                    limit: params.limit ?? 20, ...(params.space === undefined ? {} : { spaceId: params.space }),
                                });
                            }),
                            render: render((searches) => searches.map((search) => [
                                `Workspace ${search.spaceId}: ${search.results.length} returned (Notion total: ${search.total}${search.total === 100 ? "+" : ""})`,
                                ...search.results.map((page) => [
                                    `- [${lineText(page.title || "Untitled").replace(/[\\\[\]]/g, "\\$&")}](${page.url})`,
                                    `  Created by ${page.created_by ?? page.created_by_id} · Edited by ${page.last_edited_by ?? page.last_edited_by_id}`,
                                    ...(page.excerpt === "" ? [] : [`  ${lineText(page.excerpt)}`]),
                                ].join("\n")),
                            ].join("\n\n")).join("\n\n") || "No accessible Notion workspaces"),
                        })] : [])] });
        const writes = asana?.writes;
        const createTask = writes?.create;
        const depend = writes?.depend;
        if (service === "asana" && asana !== undefined)
            return defineGroup({ ...group, description: "Browse Asana projects, edit tasks and comments, and manage login.", children: [...group.children, ...users,
                    ...(asana.api ? [defineCommand({
                            name: "api", description: "Call an Asana API path with the configured write identity. Returns HTTP status, body and retry_after, including non-2xx responses.", positional: ["method", "path"],
                            params: S.Object({ method: S.Enum(["GET", "POST", "PUT", "DELETE"]), path: S.String(), data: S.Optional(S.Json()) }),
                            handler: ({ params }) => userFacing(async () => {
                                if (params.data !== undefined && (!params.data || typeof params.data !== "object" || Array.isArray(params.data)))
                                    throw new UserError("--data requires a JSON object.");
                                return asana.api(params.method, params.path, params.data);
                            }),
                            render: render((response) => JSON.stringify(response, null, 2)),
                        })] : []),
                    defineGroup({ name: "projects", description: "Browse projects.", children: [defineCommand({
                                name: "list", description: "List active projects by workspace and team.", params: S.Object({}),
                                handler: () => userFacing(() => asana.projects()),
                                render: render((workspaces) => workspaces.map((workspace) => [
                                    lineText(workspace.name),
                                    ...(workspace.teams.length === 0 ? ["  (no active projects)"] : workspace.teams.flatMap((team, i) => {
                                        const last = i === workspace.teams.length - 1;
                                        return [`${last ? "└──" : "├──"} ${lineText(team.name)}`, ...team.projects.map((project, j) => `${last ? "    " : "│   "}${j === team.projects.length - 1 ? "└──" : "├──"} ${lineText(project.name)}  ${project.gid}`)];
                                    })),
                                ].join("\n")).join("\n\n") || "No workspaces"),
                            }), defineCommand({
                                name: "show", description: "Show a project and its sections in project order.", positional: ["project"],
                                params: S.Object({ project: S.String({ description: "Asana project ID." }) }),
                                handler: ({ params }) => userFacing(() => asana.project(params.project)),
                                render: render((project) => [lineText(project.name), project.permalink_url, "", "Sections:", ...project.sections.map((section) => `- ${lineText(section.name)}  ${section.gid}`)].join("\n")),
                            })] }),
                    defineGroup({ name: "tasks", description: "Browse, create, and edit tasks.", children: [defineCommand({
                                name: "list", description: "List tasks in a project, with completion status and task IDs.", positional: ["project"],
                                params: S.Object({ project: S.String({ description: "Asana project ID." }) }),
                                handler: ({ params }) => userFacing(() => asana.tasks(params.project)),
                                render: render((tasks) => tasks.map((task) => `- [${task.completed ? "x" : " "}] ${lineText(task.name)}  ${task.gid}`).join("\n") || "No tasks"),
                            }), defineCommand({
                                name: "show", description: "Show a task's properties, custom field IDs, Markdown description, comments, and activity.", positional: ["task"],
                                params: S.Object({ task: S.String({ description: "Asana task ID." }) }),
                                handler: ({ params }) => userFacing(() => asana.show(params.task)), render: wirePresentation.view,
                            }), ...(depend ? [defineCommand({
                                    name: "depend", description: "Make a task depend on another task without changing existing dependencies.", positional: ["task"],
                                    params: S.Object({ task: S.String({ description: "Task that must wait." }), on: S.String({ description: "Task that must finish first." }) }),
                                    handler: ({ params }) => userFacing(() => depend(params.task, params.on)),
                                    render: render((result) => `Task ${result.task} depends on ${result.dependency}.`),
                                })] : []), ...(createTask ? [defineCommand({
                                    name: "create", description: "Create a task in a project section. List sections with wire asana projects show <project>.", positional: ["project"],
                                    params: S.Object({
                                        project: S.String({ description: "Asana project ID." }),
                                        title: S.String({ description: "Task name." }),
                                        section: S.String({ description: "Section ID or exact section name." }),
                                        body: S.Optional(S.String({ description: "Description in Markdown." })),
                                        assignee: S.Optional(S.String({ description: "Email, user ID, or me." })),
                                    }),
                                    handler: ({ params }) => userFacing(() => createTask(params.project, params.title, params.section, params.body, params.assignee)),
                                    render: render((task) => `Created task ${task["gid"]}: ${task["permalink_url"]}\n${task["warning"] ? `Warning: ${task["warning"]}` : `Section: ${task["section"]["name"]}`}`),
                                })] : []), ...(writes ? [defineCommand({
                                    name: "edit", description: "Update task properties. Use --fields with a JSON object for other writable Asana properties, including custom_fields keyed by ID.", positional: ["task"],
                                    params: S.Object({
                                        task: S.String({ description: "Asana task ID." }),
                                        title: S.Optional(S.String({ description: "New task name." })),
                                        body: S.Optional(S.String({ description: "New description in Markdown." })),
                                        assignee: S.Optional(S.String({ description: "Email, user ID, or me." })),
                                        due: S.Optional(S.String({ description: "Due date (YYYY-MM-DD)." })),
                                        fields: S.Optional(S.Json()),
                                    }),
                                    handler: ({ params: { task, fields, title, body, assignee, due } }) => userFacing(async () => {
                                        if (fields !== undefined && (!fields || typeof fields !== "object" || Array.isArray(fields)))
                                            throw new UserError("--fields requires a JSON object.");
                                        const changes = { ...fields };
                                        for (const [key, value] of Object.entries({ name: title, notes: body, assignee, due_on: due })) {
                                            if (value === undefined)
                                                continue;
                                            if (Object.hasOwn(changes, key))
                                                throw new UserError(`Task field specified twice: ${key}.`);
                                            changes[key] = value;
                                        }
                                        return writes.edit(task, changes);
                                    }),
                                    render: render((task) => `Updated task ${task["gid"]}: ${task["permalink_url"]}`),
                                }), defineCommand({
                                    name: "move", description: "Move a task to a section within one of its projects.", positional: ["task"],
                                    params: S.Object({ task: S.String({ description: "Asana task ID." }), project: S.String({ description: "Project containing the task." }), section: S.String({ description: "Section name or ID from projects show." }) }),
                                    handler: ({ params }) => userFacing(() => writes.move(params.task, params.project, params.section)),
                                    render: render((result) => `Task ${result.task} is in ${lineText(result.section.name)} (${result.section.gid}).`),
                                }), defineCommand({
                                    name: "comment", description: "Add a Markdown comment to a task.", positional: ["task"],
                                    params: S.Object({ task: S.String({ description: "Asana task ID." }), body: S.String({ description: "Comment in Markdown." }) }),
                                    handler: ({ params }) => userFacing(() => writes.comment(params.task, params.body)),
                                    render: render((comment) => `Added comment ${comment["gid"]}`),
                                })] : [])] }),
                    ...(writes ? [defineGroup({ name: "comments", description: "Edit and delete Asana comments.", children: [defineCommand({
                                    name: "edit", description: "Replace an editable comment using its story ID from tasks show.", positional: ["comment"],
                                    params: S.Object({ comment: S.String({ description: "Comment ID from tasks show." }), body: S.String({ description: "Replacement comment in Markdown." }) }),
                                    handler: ({ params }) => userFacing(() => writes.editComment(params.comment, params.body)),
                                    render: render((comment) => `Updated comment ${comment["gid"]}`),
                                }), defineCommand({
                                    name: "delete", description: "Permanently delete a comment using its story ID from tasks show.", positional: ["comment"],
                                    params: S.Object({ comment: S.String({ description: "Comment ID from tasks show." }) }),
                                    handler: ({ params }) => userFacing(() => writes.deleteComment(params.comment)),
                                    render: render((comment) => `Deleted comment ${comment["gid"]}`),
                                })] })] : []),
                ] });
        if (service === "ashby" && options.ashby) {
            const run = options.ashby;
            return defineGroup({ ...group, description: "Read your interviews and sync feedback drafts.", children: [...group.children,
                    ...[["interviews", "List your upcoming interviews."], ["pending", "List interviews awaiting your feedback."], ["latest", "Read your most recently submitted feedback."]].map(([name, description]) => defineCommand({
                        name, description, params: S.Object({}), handler: () => userFacing(() => run(name)), render: render(v => v),
                    })),
                    ...[["prep", "Read the interview briefing and candidate background."], ["template", "Print your editable Markdown feedback draft."]].map(([name, description]) => defineCommand({
                        name, description, positional: ["url"], params: S.Object({ url: S.String({ description: "Interview briefing URL." }) }), handler: ({ params }) => userFacing(() => run(name, params.url)), render: render(v => v),
                    })),
                    defineCommand({ name: "sync", description: "Save edited Markdown sections as drafts. Blank answers are skipped. Final submission is manual.", positional: ["file"], params: S.Object({ file: S.String({ description: "Markdown file created with ashby template." }) }), handler: ({ params }) => userFacing(() => run("sync", params.file)), render: render(v => v) }),
                ] });
        }
        if (service === "zoom" && options.scrapeZoom)
            return defineGroup({ ...group, children: [...group.children, defineCommand({
                        name: "scrape", scope: ["cli"], description: "Sync available Zoom Hub transcripts into ./zoom without deleting existing files.", params: S.Object({}),
                        handler: () => userFacing(options.scrapeZoom),
                        render: render(v => `Zoom: ${v.downloaded} downloaded, ${v.unchanged} unchanged, ${v.unavailable} unavailable, ${v.locallyModified} locally modified.`),
                    })] });
        if (service !== "slack")
            return users.length === 0 ? group : defineGroup({ ...group, children: [...group.children, ...users] });
        return defineGroup({ name: "slack", description: "Read Slack channels, DMs, and threads, send Markdown, and manage login.", children: [preview, defaultAttach, sync(false), ...group.children, ...users, ...(sendSlack === undefined ? [] : [defineCommand({
                        name: "send",
                        description: "Send Markdown to a channel, email, @username, user ID, or URL. Top-level --- separators split it into a parent and thread replies; a thread URL replies there.",
                        positional: ["destination", "markdown"],
                        params: S.Object({ destination: S.String({ description: "Slack channel name (with #), email, @username, user ID, conversation ID or URL, or thread URL to reply to." }), markdown: S.String({ description: "Message in Markdown. Mention by email with [@Name](mailto:email), or use <@U123>. Separate thread messages with blank lines around ---." }) }),
                        handler: ({ params }) => userFacing(() => sendSlack(params.destination, params.markdown)),
                        render: render((result) => `Sent: ${[result, ...result.replies ?? []].map((message) => message.url).join("\n")}`),
                    })]), ...(editSlack === undefined ? [] : [defineCommand({
                        name: "edit",
                        description: "Edit a message by URL. Sections after --- are appended as thread replies.",
                        positional: ["url", "markdown"],
                        params: S.Object({ url: S.String({ description: "URL of your Slack message to edit." }), markdown: S.String({ description: "Replacement Markdown, with email mentions and optional --- thread separators." }) }),
                        handler: ({ params }) => userFacing(() => editSlack(params.url, params.markdown)),
                        render: render((result) => `Updated: ${[result, ...result.replies ?? []].map((message) => message.url).join("\n")}`),
                    })])] });
    };
    return defineGroup({
        name: "",
        description: "Sync web resources with local Markdown.",
        scope: ["cli", "mcp", "sdk"],
        children: [
            defaultAttach,
            ...(options.scrapeDrive ? [defineGroup({ name: "gdrive", description: "Download Google Drive folders and spreadsheets.", scope: ["cli"], children: [
                        ...(options.previewDrive ? [defineCommand({ name: "preview", description: "List a Drive folder or read a file without saving it.", scope: ["cli"], positional: ["url"],
                                params: S.Object({ url: S.String({ description: "Google Drive folder or file URL." }) }),
                                handler: ({ params }) => userFacing(() => options.previewDrive(params.url)), render: render(v => v),
                            })] : []),
                        defineCommand({ name: "scrape", description: "Download a folder, or a spreadsheet and its linked Drive files, into its own directory. Run there without a URL to refresh.", scope: ["cli"], positional: ["url"],
                            params: S.Object({ url: S.Optional(S.String({ description: "Google Drive folder or Google Sheets URL." })), "delete-verified-docx": S.Optional(S.Boolean({ description: "Remove local DOCX files only after independently verifying their Markdown." })), "delete-verified-pdfs": S.Optional(S.Boolean({ description: "Remove local PDFs only after verifying their Markdown independently. Originals are kept by default." })) }),
                            handler: ({ params }) => userFacing(() => options.scrapeDrive(params.url, params["delete-verified-pdfs"], params["delete-verified-docx"])), render: render(v => v),
                        }),
                    ] })] : []),
            ...(options.calendarAgenda ? [defineGroup({ name: "google-calendar", description: "Read Google Calendar.", scope: ["cli"], children: [
                        defineCommand({ name: "agenda", description: "List events overlapping a local day across readable calendars.", scope: ["cli"],
                            params: S.Object({
                                date: S.Optional(S.String({ description: "Local date (YYYY-MM-DD); omit for today." })),
                                "calendar-id": S.Optional(S.String({ description: "Read only this calendar ID." })),
                            }),
                            handler: ({ params }) => options.calendarAgenda(params.date, params["calendar-id"]), render: render(formatAgenda), }),
                    ] })] : []),
            ...(latticeRoot ? [defineGroup({ name: "lattice", scope: ["cli"], description: "Read reviews and fill your drafts.", children: [
                        ...[["requests", "List open assignments from a Lattice review requests URL.", options.latticeRequests], ["template", "Print the current review form as editable Markdown.", options.latticeTemplate]].flatMap(([name, description, run]) => run ? [defineCommand({
                                name, description, scope: ["cli"], positional: ["url"], params: S.Object({ url: S.String({ description: "Lattice review URL." }) }), handler: ({ params }) => userFacing(() => run(params.url)), render: render(v => v),
                            })] : []),
                        ...(options.latticeSync ? ["sync", "sync-drafts"].map(name => defineCommand({ name, hidden: name === "sync-drafts", description: "Create lattice-drafts-YYYY and save edited answers as drafts. Inside the folder the URL is optional. Placeholders stay local.", scope: ["cli"], positional: ["url"],
                            params: S.Object({ url: S.Optional(S.String({ description: "Cycle requests URL; required on the first run." })), file: S.Optional(S.String({ description: "Sync only this tracked Markdown draft." })) }),
                            handler: ({ params }) => userFacing(() => options.latticeSync(params.url, params.file)), render: render(v => v),
                        })) : []),
                        ...(options.latticeFill ? [defineCommand({ name: "fill", description: "Save a review draft without submitting. Use the displayed option, yes/no or true/false for binary choices, or one option per line for multiple selections.", scope: ["cli"], positional: ["url", "file"],
                                params: S.Object({ url: S.String({ description: "Your Lattice review response URL." }), file: S.String({ description: "Markdown file with the template’s question headings." }) }),
                                handler: ({ params }) => userFacing(() => options.latticeFill(params.url, params.file)), render: render(v => v),
                            })] : []),
                        defineCommand({ name: "scrape", hidden: true, scope: ["cli"], description: "Download Lattice history.", params: S.Object({}),
                            handler: () => userFacing(async () => wire.downloadSource(await latticeRoot(), currentDirectory)), render: wirePresentation.download }),
                    ] })] : []),
            defineCommand({
                name: "init",
                description: "Initialize a wire workspace in the current directory.",
                params: S.Object({
                    backend: S.Optional(S.Enum(["files", "sqlite"], { default: defaultWireBackend, description: "Registry backend: files or sqlite." })),
                }),
                handler: ({ params }) => userFacing(() => wire.init(currentDirectory, params.backend, registryPathForBackend(params.backend))),
                render: wirePresentation.init,
            }),
            preview,
            defineCommand({
                name: "switch-db",
                description: "Convert the workspace registry between sqlite and files.",
                scope: ["cli"],
                hidden: true,
                params: S.Object({}),
                handler: () => userFacing(() => wire.switchBackend(currentDirectory)),
                render: wirePresentation.switchBackend,
            }),
            sync(true),
            defineCommand({
                name: "status", scope: ["cli"], description: "Show local changes or conflicts for one tracked document.",
                positional: ["resource"], params: S.Object({ resource }),
                handler: ({ params }) => userFacing(() => wire.historyStatus(params.resource, currentDirectory)),
                render: render(historyStatusText),
            }),
            defineCommand({
                name: "history", scope: ["cli"], description: "List local revisions, newest first.",
                positional: ["resource"], params: S.Object({ resource,
                    patch: S.Optional(S.Boolean({ short: "p", description: "Show a unified diff against the first parent of each revision." })),
                }),
                handler: ({ params }) => userFacing(async () => wire.historyLog(params.resource, currentDirectory, params.patch ? (await import("./document-shell.js")).documentDiff : undefined)),
                render: { ...render(revisions => historyText(revisions)),
                    rich: (revisions, primitives) => richText(historyText(revisions, primitives.getTheme()), primitives),
                },
            }),
            defineCommand({
                name: "diff", scope: ["cli"], description: "Compare two versions. Defaults to the last sync and working copy.",
                positional: ["resource"], params: S.Object({ resource,
                    from: S.Optional(S.String({ description: "Revision ID, base, working, local, remote, editor, or shell." })),
                    to: S.Optional(S.String({ description: "Revision ID, base, working, local, remote, editor, or shell." })),
                }),
                handler: ({ params }) => userFacing(async () => {
                    const d = await wire.historyDiff(params.resource, currentDirectory, params.from, params.to);
                    const { documentDiff } = await import("./document-shell.js");
                    return { from: d.from, to: d.to, diff: await documentDiff(d.from, d.to, d.before, d.after) };
                }),
                render: render(result => result.diff || "No changes."),
            }),
            defineCommand({
                name: "conflicts", scope: ["cli"], description: "Show both saved sides of an unresolved conflict.",
                positional: ["resource"], params: S.Object({ resource }),
                handler: ({ params }) => userFacing(async () => (await wire.historyStatus(params.resource, currentDirectory)).conflict),
                render: render(c => c && "editor" in c ?
                    `editor: ${c.editor}\nshell: ${c.shell}\nCompare with wire diff <resource> --from editor --to shell. Edit the working file and resolve working, or choose editor or shell.` : c ?
                    `base: ${c.base}\nlocal: ${c.local}\nremote: ${c.remote}\nCompare with wire diff <resource> --from local --to remote, then wire resolve <resource> <choice>.` : "No conflicts."),
            }),
            defineCommand({
                name: "resolve", scope: ["cli"], description: "Resolve a conflict locally. Sync to publish.",
                positional: ["resource", "choice"], params: S.Object({ resource,
                    choice: S.Enum(["local", "remote", "working", "editor", "shell"], { description: "Choose a saved side of the conflict, or working to keep your edited file." }),
                }),
                handler: ({ params }) => userFacing(() => wire.resolveConflict(params.resource, currentDirectory, params.choice)),
                render: render(historyStatusText),
            }),
            defineCommand({
                name: "shell", scope: ["cli"], description: "Run a quoted safe-bash script on /document.md. Successful edits stay local until sync.",
                positional: ["resource", "script"], params: S.Object({ resource,
                    script: S.String({ description: "Shell script; /document.md is the only tracked file in the in-memory filesystem." }),
                }),
                handler: ({ params }) => userFacing(async () => {
                    const d = await wire.historyDiff(params.resource, currentDirectory, "working", "working");
                    const { editDocument } = await import("./document-shell.js");
                    const { edited, stdout, stderr } = await editDocument(d.before, params.script).catch(error => { throw new UserError(thrownMessage(error)); });
                    const changed = edited !== d.before;
                    if (changed)
                        await wire.checkpoint(params.resource, currentDirectory, d.before, edited, d.token);
                    return { changed, stdout, stderr };
                }),
                render: render(r => [r.stdout.trimEnd(), r.stderr.trimEnd(), r.changed ? "Saved locally. Run wire sync to publish." : "No changes."].filter(Boolean).join("\n")),
            }),
            defineCommand({
                name: "download",
                description: "Download a source URL as local Markdown without tracking it.",
                positional: ["url"],
                params: S.Object({ url: S.String({ description: "Supported source URL to download." }) }),
                handler: ({ params }) => userFacing(() => wire.downloadSource(params.url, currentDirectory)),
                render: wirePresentation.download,
            }),
            defineCommand({
                name: "detach",
                description: "Download one registered resource and stop tracking it.",
                positional: ["resource"],
                params: S.Object({ resource: S.String({ description: "Registered resource URL, resource ID, or Markdown path." }) }),
                handler: ({ params }) => userFacing(() => wire.detach(params.resource, currentDirectory)),
                render: wirePresentation.detach,
            }),
            defineCommand({
                name: "watch",
                description: "Continuously sync a registered Markdown file.",
                scope: ["cli"],
                positional: ["file"],
                params: S.Object({ file: S.String({ description: "Registered Markdown path to watch." }) }),
                handler: ({ params }) => userFacing(() => wire.watch(params.file, currentDirectory)),
                render: wirePresentation.watch,
            }),
            defineCommand({
                name: "open",
                description: "Open a registered resource URL and show details.",
                positional: ["resource"],
                params: S.Object({ resource: S.String({ description: "Registered resource URL, resource ID, or Markdown path." }) }),
                handler: ({ params }) => userFacing(() => wire.openResource(params.resource, currentDirectory)),
                render: wirePresentation.open,
            }),
            defineCommand({
                name: "sync-all",
                description: "Sync this directory tree; continue after failures.",
                params: S.Object({}),
                handler: () => userFacing(() => wire.syncAll(currentDirectory)),
                render: wirePresentation.syncAll,
            }),
            ...(auth === undefined ? [] : authServices.map(authCommand)),
        ],
        default: defaultAttach,
    });
}
//# sourceMappingURL=root.js.map