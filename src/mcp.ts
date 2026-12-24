// The slskd MCP server (ADR 0001): our own ten slskd_ tools over slskd's REST
// API, as "Which slskd actions become tools?" decided. Seven read tools and
// three write tools (download, cancel, retry), none with a confirm gate: Eric
// can cancel a download afterwards. Uploads, chat and rooms, settings, server
// connect/disconnect, restart/shutdown, share rescans and file deletion have no
// tool, and the readwrite API key can't reach the admin ones anyway.
//
// - createMcpHandler builds one McpServer per request; all of them share one
//   Slskd client, which runs search starts and enqueues one at a time.
// - Every /mcp request needs a client token (src/client-tokens.ts,
//   skylight-mcp-nas's ADR 0003).
// - A tool that fails returns a tool error; nothing in one request takes the
//   process down.

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { McpServer, createMcpHandler, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ClientTokens } from './client-tokens.ts';
import { directoryFiles, groupResponses, page, type Filter } from './results.ts';
import { SlskdError, type Search, type Slskd, type Transfer } from './slskd.ts';

export interface McpDeps {
  slskd: Slskd;
  /** How often slskd_search re-reads a running search; tests shorten it. */
  pollMs?: number;
}

/** The tools' names, in the order tools/list gives them. */
export const TOOL_NAMES = [
  'slskd_status',
  'slskd_search',
  'slskd_search_results',
  'slskd_browse_user',
  'slskd_user_info',
  'slskd_downloads',
  'slskd_shares',
  'slskd_download',
  'slskd_cancel_download',
  'slskd_retry_download',
] as const;

const REALM = 'slskd-gateway';

/** A known condition the caller should hear about, such as a transfer that
 * can't be retried. */
export class Refusal extends Error {}

const READ = { readOnlyHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

const username = z.string().min(1).describe('A Soulseek username, exactly as search results or slskd_downloads give it.');
const filterFields = {
  extensions: z
    .array(z.string())
    .optional()
    .describe('Keep only these file extensions, without the dot, e.g. ["flac"] or ["mp3", "m4a"].'),
  min_bitrate: z.number().int().positive().optional().describe('Keep only files with at least this bit rate in kbps (lossy files report one).'),
};
const limit = (fallback: number, max: number, what: string) =>
  z.number().int().min(1).max(max).optional().describe(`How many ${what} to return, at most ${max}. Defaults to ${fallback}.`);
const offset = z.number().int().min(0).optional().describe('Skip this many, to page through a long answer. Defaults to 0.');

const FILE_ENTRY =
  'Each file gives its full `filename` (the path the peer shares it under) and `size` in bytes: pass both unchanged to slskd_download.';

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function filterOf(input: { extensions?: string[] | undefined; min_bitrate?: number | undefined }, user?: string): Filter {
  return {
    extensions: input.extensions?.map((ext) => ext.replace(/^\./, '').toLowerCase()),
    minBitRate: input.min_bitrate,
    username: user,
  };
}

/** Runs one tool call and turns what it returns into JSON text, or what it
 * throws into a tool error. */
async function answer(tool: string, work: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return { content: [{ type: 'text', text: JSON.stringify(await work(), null, 2) }] };
  } catch (err) {
    if (err instanceof Refusal || err instanceof SlskdError) {
      console.log(`mcp: ${tool} refused: ${message(err)}`);
      return { isError: true, content: [{ type: 'text', text: message(err) }] };
    }
    console.error(`mcp: ${tool} failed: ${message(err)}`);
    return { isError: true, content: [{ type: 'text', text: `${tool} failed: ${message(err)}` }] };
  }
}

function searchSummary(search: Search) {
  return {
    searchId: search.id,
    searchText: search.searchText,
    state: search.state,
    complete: search.isComplete,
    responseCount: search.responseCount,
    fileCount: search.fileCount,
  };
}

async function searchResults(
  slskd: Slskd,
  search: Search,
  input: { extensions?: string[] | undefined; min_bitrate?: number | undefined; username?: string | undefined; max_folders?: number | undefined; offset?: number | undefined },
) {
  const responses = await slskd.searchResponses(search.id);
  const folders = groupResponses(responses, filterOf(input, input.username));
  const shown = page(folders, input.offset ?? 0, input.max_folders ?? 15);
  return {
    ...searchSummary(search),
    folders: shown.items,
    folderCount: shown.total,
    offset: shown.offset,
    moreFolders: shown.more,
  };
}

function isRetryable(state: string): boolean {
  return state.includes('Completed') && !state.includes('Succeeded');
}

function transferSummary(t: Transfer) {
  return {
    id: t.id,
    username: t.username,
    filename: t.filename,
    size: t.size,
    state: t.state,
    percentComplete: t.percentComplete === undefined ? undefined : Math.round(t.percentComplete * 10) / 10,
    averageSpeed: t.averageSpeed ? Math.round(t.averageSpeed) : undefined,
    placeInQueue: t.placeInQueue ?? undefined,
    error: t.exception ?? undefined,
    requestedAt: t.requestedAt,
    endedAt: t.endedAt ?? undefined,
  };
}

const STATE_GROUPS = {
  active: (s: string) => !s.includes('Completed'),
  queued: (s: string) => s.includes('Queued'),
  in_progress: (s: string) => s.includes('InProgress') || s.includes('Initializing'),
  succeeded: (s: string) => s.includes('Succeeded'),
  failed: isRetryable,
  all: () => true,
} as const;

/** One McpServer with the ten tools; the handler builds one per request. */
export function slskdMcpServer(deps: McpDeps): McpServer {
  const { slskd } = deps;
  const pollMs = deps.pollMs ?? 1_000;
  const server = new McpServer({ name: 'slskd-mcp-nas', version: '1.0.0' });

  server.registerTool(
    'slskd_status',
    {
      title: 'slskd status',
      description:
        "slskd's version and its connection to the Soulseek network: whether it is connected and logged in, and as which Soulseek user. " +
        'Check this first when searches return nothing.',
      inputSchema: z.object({}),
      annotations: READ,
    },
    () =>
      answer('slskd_status', async () => {
        const [server, version] = await Promise.all([slskd.server(), slskd.version()]);
        return {
          version,
          soulseek: {
            state: server.state,
            connected: server.isConnected,
            loggedIn: server.isLoggedIn,
            username: server.username,
            address: server.address,
          },
        };
      }),
  );

  server.registerTool(
    'slskd_search',
    {
      title: 'Search Soulseek',
      description:
        'Searches the Soulseek network and waits for results, up to `wait_seconds`. Returns the search id and the matching files grouped ' +
        'per peer folder (usually one album or release per folder), best sources first: peers with a free upload slot, then the shortest ' +
        `queue, then the fastest. ${FILE_ENTRY} Results keep arriving after the wait ends while the search runs: call ` +
        'slskd_search_results with the search id for later results, other filters or the next page. Writes nothing.',
      inputSchema: z.object({
        query: z.string().min(1).describe('What to search for, e.g. "artist album" or "artist title". Soulseek matches every word.'),
        ...filterFields,
        wait_seconds: z
          .number()
          .int()
          .min(0)
          .max(90)
          .optional()
          .describe('How long to wait for the search to finish before answering with what has arrived. Defaults to 20.'),
        search_timeout: z
          .number()
          .int()
          .min(5)
          .max(120)
          .optional()
          .describe("slskd ends the search this many seconds after the last response arrives. Defaults to slskd's 15."),
        max_folders: limit(15, 50, 'folders'),
      }),
      annotations: READ,
    },
    (input) =>
      answer('slskd_search', async () => {
        let search = await slskd.startSearch({
          id: randomUUID(),
          searchText: input.query,
          ...(input.search_timeout === undefined ? {} : { searchTimeout: input.search_timeout }),
        });
        const deadline = Date.now() + (input.wait_seconds ?? 20) * 1000;
        while (!search.isComplete && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
          search = await slskd.search(search.id);
        }
        return searchResults(slskd, search, input);
      }),
  );

  server.registerTool(
    'slskd_search_results',
    {
      title: 'Search results',
      description:
        'Re-reads an earlier search by its id: the results that have arrived so far, grouped per peer folder and ranked as slskd_search ' +
        `does, optionally filtered by extension, bit rate or peer, a page at a time with \`offset\`. ${FILE_ENTRY} ` +
        'slskd keeps searches for 7 days. Writes nothing.',
      inputSchema: z.object({
        search_id: z.string().uuid().describe('The searchId slskd_search returned.'),
        ...filterFields,
        username: username.optional().describe('Keep only this peer\'s folders.'),
        max_folders: limit(15, 50, 'folders'),
        offset,
      }),
      annotations: READ,
    },
    (input) => answer('slskd_search_results', async () => searchResults(slskd, await slskd.search(input.search_id), input)),
  );

  server.registerTool(
    'slskd_browse_user',
    {
      title: "Browse a peer's share",
      description:
        "Looks at what one peer shares. Without `directory`: the peer's folders (name and file count), optionally only those whose path " +
        'contains `contains`. With `directory`: the files in that one folder. ' +
        `${FILE_ENTRY} Browsing a large share can take a minute. Writes nothing.`,
      inputSchema: z.object({
        username,
        directory: z.string().optional().describe('A folder path exactly as a search result or an earlier browse gives it.'),
        contains: z.string().optional().describe('Without `directory`: keep only folders whose path contains this text (case-insensitive).'),
        ...filterFields,
        max_results: limit(50, 200, 'folders or files'),
        offset,
      }),
      annotations: READ,
    },
    (input) =>
      answer('slskd_browse_user', async () => {
        const max = input.max_results ?? 50;
        if (input.directory !== undefined) {
          const dirs = await slskd.directory(input.username, input.directory);
          const files = dirs.flatMap((dir) => directoryFiles(dir, filterOf(input)));
          const shown = page(files, input.offset ?? 0, max);
          return { username: input.username, directory: input.directory, files: shown.items, fileCount: shown.total, offset: shown.offset, moreFiles: shown.more };
        }
        const browse = await slskd.browse(input.username);
        const needle = input.contains?.toLowerCase();
        const folders = browse.directories
          .filter((dir) => needle === undefined || dir.name.toLowerCase().includes(needle))
          .map((dir) => ({ directory: dir.name, fileCount: dir.fileCount }))
          .sort((a, b) => a.directory.localeCompare(b.directory));
        const shown = page(folders, input.offset ?? 0, max);
        return {
          username: input.username,
          folders: shown.items,
          folderCount: shown.total,
          offset: shown.offset,
          moreFolders: shown.more,
          lockedFolderCount: browse.lockedDirectoryCount ?? browse.lockedDirectories?.length ?? 0,
        };
      }),
  );

  server.registerTool(
    'slskd_user_info',
    {
      title: 'Peer info',
      description:
        "One peer's presence (online, away or offline), whether they have a free upload slot, their queue length, upload slots and " +
        'profile description. Writes nothing.',
      inputSchema: z.object({ username }),
      annotations: READ,
    },
    ({ username: user }) =>
      answer('slskd_user_info', async () => {
        const [status, info] = await Promise.all([slskd.userStatus(user), slskd.userInfo(user)]);
        return { username: user, presence: status.presence, isPrivileged: status.isPrivileged, ...info };
      }),
  );

  server.registerTool(
    'slskd_downloads',
    {
      title: 'Downloads',
      description:
        "slskd's downloads: a count per state, and the downloads in the chosen `state` group, newest first. Groups: active (not finished), " +
        'queued, in_progress, succeeded, failed (errored, rejected, timed out or cancelled: what slskd_retry_download can retry) or all. ' +
        'Each gives the `id` and `username` that slskd_cancel_download and slskd_retry_download take. Finished downloads land in the ' +
        "NAS's Soulseek Downloads folder, which syncs to Eric's Mac. Writes nothing.",
      inputSchema: z.object({
        state: z.enum(['active', 'queued', 'in_progress', 'succeeded', 'failed', 'all']).optional().describe('Which downloads to list. Defaults to active.'),
        username: username.optional().describe('Only downloads from this peer.'),
        max_results: limit(50, 200, 'downloads'),
        offset,
      }),
      annotations: READ,
    },
    (input) =>
      answer('slskd_downloads', async () => {
        const all = (await slskd.downloads())
          .flatMap((user) => user.directories.flatMap((dir) => dir.files))
          .filter((t) => input.username === undefined || t.username === input.username);
        const counts: Record<string, number> = {};
        for (const t of all) counts[t.state] = (counts[t.state] ?? 0) + 1;
        const group = input.state ?? 'active';
        const chosen = all
          .filter((t) => STATE_GROUPS[group](t.state))
          .sort((a, b) => (b.requestedAt ?? '').localeCompare(a.requestedAt ?? ''))
          .map(transferSummary);
        const shown = page(chosen, input.offset ?? 0, input.max_results ?? 50);
        return { counts, state: group, downloads: shown.items, total: shown.total, offset: shown.offset, more: shown.more };
      }),
  );

  server.registerTool(
    'slskd_shares',
    {
      title: 'What slskd shares',
      description:
        "The folders slskd shares with the Soulseek network from the NAS (read-only), with their directory and file counts. Writes nothing.",
      inputSchema: z.object({}),
      annotations: READ,
    },
    () =>
      answer('slskd_shares', async () => {
        const hosts = await slskd.shares();
        return {
          shares: Object.entries(hosts).flatMap(([host, shares]) =>
            shares.map((s) => ({ host, alias: s.alias, remotePath: s.remotePath, excluded: s.isExcluded, directories: s.directories, files: s.files })),
          ),
        };
      }),
  );

  server.registerTool(
    'slskd_download',
    {
      title: 'Download files',
      description:
        'Queues files from one peer for download, straight away. Take `username`, `filename` and `size` unchanged from slskd_search, ' +
        'slskd_search_results or slskd_browse_user. A whole folder is one call with every file in it. Files land in the NAS\'s ' +
        "Soulseek Downloads folder, which syncs to Eric's Mac; nothing is shared until Eric moves it into his library. " +
        'Returns what slskd queued and what it refused. Follow progress with slskd_downloads.',
      inputSchema: z.object({
        username,
        files: z
          .array(z.object({ filename: z.string().min(1), size: z.number().int().nonnegative() }))
          .min(1)
          .max(200)
          .describe('The files to queue, all from this peer.'),
      }),
      annotations: WRITE,
    },
    (input) =>
      answer('slskd_download', async () => {
        const result = await slskd.enqueue(input.username, input.files);
        return { username: input.username, requested: input.files.length, enqueued: result?.enqueued ?? [], failed: result?.failed ?? [] };
      }),
  );

  server.registerTool(
    'slskd_cancel_download',
    {
      title: 'Cancel a download',
      description:
        'Cancels one download by the `username` and `id` slskd_downloads gives. With `remove: true` it also drops the download from ' +
        "slskd's list. It never deletes a file that already finished.",
      inputSchema: z.object({
        username,
        id: z.string().min(1).describe('The download id from slskd_downloads.'),
        remove: z.boolean().optional().describe('Also remove it from the download list. Defaults to false.'),
      }),
      annotations: WRITE,
    },
    (input) =>
      answer('slskd_cancel_download', async () => {
        await slskd.cancelDownload(input.username, input.id, input.remove ?? false);
        return { cancelled: true, username: input.username, id: input.id, removed: input.remove ?? false };
      }),
  );

  server.registerTool(
    'slskd_retry_download',
    {
      title: 'Retry a download',
      description:
        'Retries one failed download (errored, rejected, timed out or cancelled) by the `username` and `id` slskd_downloads gives: ' +
        'it queues the same file and size from the same peer again, as the slskd web UI does. Refused for a download that is still ' +
        'going or already succeeded. To get the file from a different peer, search again and use slskd_download.',
      inputSchema: z.object({ username, id: z.string().min(1).describe('The download id from slskd_downloads.') }),
      annotations: WRITE,
    },
    (input) =>
      answer('slskd_retry_download', async () => {
        const transfer = await slskd.download(input.username, input.id);
        if (!isRetryable(transfer.state)) {
          throw new Refusal(`download ${input.id} is "${transfer.state}"; only a failed download can be retried`);
        }
        const result = await slskd.enqueue(transfer.username, [{ filename: transfer.filename, size: transfer.size }]);
        return { retried: transfer.filename, username: transfer.username, previousState: transfer.state, enqueued: result?.enqueued ?? [], failed: result?.failed ?? [] };
      }),
  );

  return server;
}

export interface McpEndpoint {
  /** Handles one /mcp request: the client-token check, then MCP. */
  handle(req: IncomingMessage, res: ServerResponse): void;
  close(): Promise<void>;
}

export function mcpEndpoint(deps: McpDeps & { tokens: ClientTokens }): McpEndpoint {
  const handler = createMcpHandler(() => slskdMcpServer(deps), {
    onerror: (error) => console.error(`mcp: ${error.message}`),
  });
  const mcp = toNodeHandler(handler, { onerror: (err) => console.error(`mcp: request failed: ${message(err)}`) });
  return {
    handle(req, res) {
      const result = deps.tokens.check(req.headers.authorization);
      if (!result.ok) {
        // In userspace mode every tailnet request comes from 127.0.0.1, so the
        // peer address says nothing; the token itself is never logged.
        console.error(`gateway: refused /mcp (${result.reason})`);
        res.writeHead(401, { 'content-type': 'text/plain', 'www-authenticate': `Bearer realm="${REALM}"` }).end('unauthorized\n');
        return;
      }
      mcp(req, res).catch((err: unknown) => {
        console.error(`mcp: request failed: ${message(err)}`);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
        res.end();
      });
    },
    close: () => handler.close(),
  };
}
