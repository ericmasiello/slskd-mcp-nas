# Wrap an existing slskd MCP server, or write our own tools?

Research for [#2](https://github.com/ericmasiello/slskd-mcp-nas/issues/2), 2026-12-23.

## Answer

**Write our own tools, the ixl-nas way.** No existing slskd MCP server can be wrapped the way skylight-mcp-nas wraps `skylight-mcp`. Nothing on npm is both an MCP server and aimed at slskd. The GitHub projects are almost all Python, so they can't register tools on our Node `McpServer`. The one TypeScript project has no license, so we can't reuse it. Every candidate is a hobby project, one to ten months old, with 0–3 stars. The one npm client library, `slskd-client`, sends several requests to routes that slskd doesn't have, so it's broken against the slskd we run. slskd's REST API is small and well specified for the dozen calls we need: the gateway can call it with `fetch` and an `X-API-Key` header and add no dependencies beyond what ixl-nas already pins.

## Candidates

The searches: npm (`slskd`, `slskd mcp`, `soulseek`, `soulseek mcp`, `slskd-client`), GitHub repositories (`slskd mcp`, `soulseek mcp`) and PyPI (`slskd-mcp`, `soulseek-mcp`, `mcp-slskd`). Stars, push dates and licenses come from the GitHub API on 2026-12-23.

### MCP servers for slskd

| Project | Lang | License | Activity | Stars | Auth to slskd | Can we import it into our `McpServer`? |
| --- | --- | --- | --- | --- | --- | --- |
| [abl030/slskd-mcp](https://github.com/abl030/slskd-mcp) | Python | MIT | created and last pushed Feb 2026 | 3 | `SLSKD_API_KEY` | No (Python). Generated from openapi: one 150 KB `generated/server.py` with 93 operations, one tool per endpoint, including admin ones (options, shutdown, file delete). |
| [alephtheagent/slskd-mcp](https://github.com/alephtheagent/slskd-mcp) | Python (FastMCP) | MIT | one day of commits, Oct 2026 | 0 | username/password JWT by default (defaults `slskd`/`slskd`), API key optional | No (Python, stdio only). |
| [ZYRC-123/soulseek-mcp](https://github.com/ZYRC-123/soulseek-mcp) | Python (`mcp>=2`) | MIT | created Dec 11 2026, pushed Dec 20 | 0 | API key; can also *spawn its own slskd* (`SLSKD_AUTO_START`) and ships a wizard that writes `slskd.yml` with credentials | No (Python). Its tool design (clustering results into candidates per peer folder, `s1-c1` ids, re-sourcing failed downloads) is worth borrowing. |
| [mohsenil85/slskd-mcp](https://github.com/mohsenil85/slskd-mcp) | Python | **none** | one commit, Mar 2026 | 1 | username/password or API key | No (Python, no license). Covers chat, rooms and share rescans too. |
| [vectorless/slskd-mcp](https://github.com/vectorless/slskd-mcp) | Python + Rust | MIT | Sep 2026, "WIP" | 0 | n/a | No. |
| [xandreiAThome/slskd-mcp](https://github.com/xandreiAThome/slskd-mcp) (PyPI `slskd-mcp` 0.3.0) | Python | MIT | Dec 2026, releases v0.2.0, v0.3.0 | 0 | API key | No. It's a pipeline (MusicBrainz → OpenSubsonic dedupe → slskd → beets tagging into a Ready folder) with its own database (alembic), not a thin slskd server. |
| [xziztt/slskd-mcp](https://github.com/xziztt/slskd-mcp), [megaconfidence/seeker](https://github.com/megaconfidence/seeker), [jDmacD/jtec-mcp](https://github.com/jDmacD/jtec-mcp), [arukaraz/synthseek](https://github.com/arukaraz/synthseek) (61★) | Python / apps | MIT | Nov–Dec 2026 | 0–61 | API key | No. Each is an application (MusicBrainz checks, tagging, homelab suites, a library manager) with MCP as one face of it, not a server to wrap. |
| [ldgnu/mcp-slskd](https://github.com/ldgnu/mcp-slskd) | Python | **none** | one commit, Jun 2026 | 0 | n/a | No. |
| [jgalluzzi/slskd-mcp](https://github.com/jgalluzzi/slskd-mcp) | JS (`server.mjs`, 5 KB) + PowerShell | CC0 | one day, Aug 2026 | 0 | API key (`readwrite`) | Not a library: a hand-rolled stdio JSON-RPC loop with three tools (`search_music`, `queue_download`, `list_downloads`). Small enough to read, too small to be worth wrapping. |
| [thebartch/slskd-mcp](https://github.com/thebartch/slskd-mcp) | **TypeScript** | **none** | 4 commits, Oct 2026; `private: true`, not on npm | 0 | API key (or a dashboard bearer token) | Technically closest: it uses the same `@modelcontextprotocol/server` 2.x and zod 4 as our gateway and has 14 tools (`connection_status`, `search_start/results/list/stop/delete`, `browse_user`, `browse_directory`, `user_info`, `download_queue/list/status/cancel/clear_completed`). But with no license it's all rights reserved, and it isn't published, so we'd have to vendor unlicensed code. Useful as a reference for tool shapes only. |
| `slskrd-mcp` (npm 0.10.4) | TS | MIT | first published Dec 22 2026 | 0 | n/a | Not for slskd: it targets [slskrd](https://github.com/Cor6enDa11as/slskrd), a different Rust daemon. Unrelated despite the name. |
| Nicotine+ MCP plugins (boomspot, h-3303, ecarter) | Python | GPL-3.0 / MIT | 2026 | 0–1 | n/a | Not for slskd. |

None is maintained in a way we could pin and audit on upgrade the way we do `skylight-mcp` (ADR 0001 of skylight-mcp-nas): no npm release, no history, no users.

### Client libraries (for writing our own)

| Package | License | Activity | Auth | Notes |
| --- | --- | --- | --- | --- |
| [`slskd-client`](https://www.npmjs.com/package/slskd-client) 1.0.1 ([gwenoleR/slskd-client](https://github.com/gwenoleR/slskd-client)) | MIT | 1.0.0 and 1.0.1 both published 2025-12-03, nothing since; 2 stars | `X-API-Key` only | No runtime dependencies, no install scripts, CommonJS, uses global `fetch`. **Wrong against current slskd** (checked against `~/Sites/slskd-src/repo` at `0.26.2-493-g8ae1a1a`): `transfers.enqueue` POSTs to `/transfers/downloads`, but slskd takes `POST /transfers/downloads/{username}` (`TransfersController.cs:231`); `searches.stop` PUTs to `/searches/{id}/state`, but slskd cancels with `PUT /searches/{id}` (`SearchesController.cs:210`); `users.directory` uses GET, but slskd takes `POST /users/{username}/directory` (`UsersController.cs:180`); `removeCompletedDownloads` hits `/downloads/completed`, but slskd uses `/downloads/all/completed` (`TransfersController.cs:130`). It also never URL-encodes usernames in paths, though Soulseek usernames can contain spaces. Not worth depending on. |
| [`n8n-nodes-slskd`](https://www.npmjs.com/package/n8n-nodes-slskd) 0.1.5 | MIT | Jul 2026 | n/a | An n8n node, not a library. |

## How each shape fits our gateway

- **Wrapping (skylight's shape)** needs an npm package whose tool registrars we can call on our own `McpServer` with one shared client, as `src/skylight.ts` does with `skylight-mcp`'s `register*Tools` and `makeGetClient`. Nothing qualifies. Running a Python server instead would mean a second runtime in the image, a stdio child process per session (what ADR 0001 replaced supergateway to avoid), and bridging it to Streamable HTTP. We'd also be trusting an unaudited, unversioned project with an API key that can enqueue downloads. Several of them also expose admin endpoints (options, shutdown, file deletion) that we'd have to block with a skylight-style blocklist (ADR 0002).
- **Writing our own (ixl's shape)** is `src/mcp.ts` all over again: one `McpServer` per request from `createMcpHandler`, sharing one long-lived slskd client. slskd's auth is a static API key, so there's no sign-in state to share; the "one process, one shared sign-in" concern from skylight ADR 0001 reduces to reading the key once at boot. Dependencies stay at ixl-nas's set (`@modelcontextprotocol/server`, `@modelcontextprotocol/node`, `zod`), with Node's own `fetch`.

## slskd's REST API, as far as tools need it

Source: `~/Sites/slskd-src/repo` (`openapi.yml`, `src/slskd/**/API/Controllers`, `docs/config.md`). Every route sits under `/api/v0`. `{username}` is `[UrlEncoded]`, so callers must `encodeURIComponent` it.

### Authentication

- **API keys** (`docs/config.md`, "API Keys"; `src/slskd/Common/Authentication/ApiKeyAuthentication.cs:32`): send the key in the `X-API-Key` header, with no sign-in and no expiry. Keys are configured under `web.authentication.api_keys.<name>` with `key` (16–255 chars), `role` (`readonly` | `readwrite` | `administrator`; named keys default to `readonly`) and `cidr` (default any address). A "primary" key can instead come from `SLSKD_API_KEY` / `--api-key` as `role=…;cidr=…;<key>`, and it defaults to `Administrator`. `slskd --generate-secret` prints a random key.
- **Username/password → JWT** (`POST /session`) is for the web UI. JWTs expire (7 days by default) and are invalidated on restart unless `jwt.key` is set. That's a worse fit for a headless gateway than a key.
- Roles: starting searches, enqueueing, cancelling, browsing users and user info all need `ReadWriteOrAdministrator`; reading searches and transfers works with any role. **Our gateway needs one named key with role `readwrite`**, never `administrator`, so options, restarts, shutdown and file deletion stay out of reach even if the gateway is compromised. Its CIDR can be pinned to the gateway's address. The docs warn that CIDR filtering doesn't see past a proxy and that slskd ignores `X-Forwarded-For`; that's fine here because the gateway calls slskd directly.

### Search

1. `POST /searches` with `{ searchText, searchTimeout?, responseLimit?, fileLimit?, filterResponses?, minimumPeerUploadSpeed?, maximumPeerQueueLength?, minimumResponseFileCount?, id? }` (`Search/API/DTO/SearchRequest.cs`). The defaults are a 15 s timeout (minimum 5, counted **from the last response**), 100 responses and 10,000 files. It returns the `Search` record right away: `SearchService.StartAsync` saves it and runs the network search in a `Task.Run` (`Search/SearchService.cs`). A process-wide semaphore allows one start at a time; a concurrent `POST` gets **429**.
2. Poll `GET /searches/{id}` for `state`, `isComplete` (`state` has the `Completed` flag), `responseCount`, `fileCount` and `lockedFileCount`. `?includeResponses=true` inlines the responses.
3. `GET /searches/{id}/responses` returns one entry per peer: username, `hasFreeUploadSlot`, `queueLength`, `uploadSpeed`, and `files[]` (filename, size, bitRate, length, extension…) plus `lockedFiles[]`.
4. `PUT /searches/{id}` cancels it; `DELETE /searches/{id}` deletes it; `GET /searches` lists them without responses. slskd keeps searches for 7 days by default (`retention.search`).

Raw responses are large (up to 10,000 file paths), so a tool must cap, rank and group them before returning, as ZYRC-123/soulseek-mcp and thebartch/slskd-mcp both do.

### Downloads (transfers)

- `POST /transfers/downloads/{username}` with `[{ filename, size }]` enqueues files from one peer. `filename` and `size` come straight from a search response or a browse.
- `POST /transfers/downloads/batches` (slskd ≥ 0.26.1) does the same for one peer with `{ username, files[], searchId?, options: { destination?, externalId? } }`. It returns 201 (all enqueued), 207 (partial) or 200 (all failed, see `failures`), and 429 while another enqueue runs. The destination is a relative, non-traversing path, which would let us sort downloads into subfolders.
- `GET /transfers/downloads[?includeRemoved]`, `GET /transfers/downloads/{username}`, `GET /transfers/downloads/{username}/{id}`: status, grouped by user and directory, with `state` (`Queued, Remotely`, `InProgress`, `Completed, Succeeded`, `Completed, Errored` …), `percentComplete`, `averageSpeed`, `bytesRemaining`.
- `GET /transfers/downloads/{username}/{id}/position`: place in the remote queue.
- `DELETE /transfers/downloads/{username}/{id}?remove=bool` cancels, optionally removing the record. `DELETE /transfers/downloads/all/completed` clears finished ones.
- **Retry has no endpoint.** The web UI retries a transfer by re-enqueueing its `filename` and `size` (`src/web/src/components/Transfers/TransferGroup.jsx:93`), and only for states containing `Completed` other than `Completed, Succeeded` (`lib/transfers.js:89`).

### Users, shares, server

- `GET /users/{username}/browse` returns a peer's whole share tree, which can be huge, so a tool must filter it by directory prefix and cap it. `GET …/browse/status` reports progress. `POST /users/{username}/directory` with `{ directory }` lists one folder.
- `GET /users/{username}/info` (description, upload slots, queue length) and `GET …/status` (online/away/offline).
- `GET /shares` and `GET /shares/{id}/contents` show what *we* share. `PUT`/`DELETE /shares` rescans and clears them, admin territory.
- `GET /server` (connected / logged in) and `GET /application`, `GET /application/version`: health. `PUT`/`DELETE /server` connect and disconnect, and `PUT`/`DELETE /application` restart and shut down. Our tools shouldn't expose any of these.

## The tools we would write

Modelled on ixl-nas `src/mcp.ts` (one `registerTool` per tool, zod input, annotations, `answer()` error handling), with an `slskd_` prefix. Which writes need Eric's say-so first ("Ask Eric before calling this") is for the safety grilling ticket, not this research.

| Tool | slskd calls | Kind |
| --- | --- | --- |
| `slskd_status` | `GET /server`, `GET /application/version` | read |
| `slskd_search` | `POST /searches`, poll `GET /searches/{id}` until complete or a bounded wait, `GET /searches/{id}/responses`; returns the search id and compact, ranked results grouped per peer folder | read (it touches the network, but changes nothing local) |
| `slskd_search_results` | `GET /searches/{id}[/responses]`: re-reads a search (more results, a filter by extension/bitrate, the next page) | read |
| `slskd_browse_user` | `GET /users/{u}/browse` (filtered by directory prefix, capped) or `POST /users/{u}/directory` | read |
| `slskd_user_info` | `GET /users/{u}/info`, `GET /users/{u}/status` | read |
| `slskd_download` | `POST /transfers/downloads/{u}` (or `/batches` with a destination) | write |
| `slskd_downloads` | `GET /transfers/downloads`, summarised by state; optional queue `position` | read |
| `slskd_cancel_download` | `DELETE /transfers/downloads/{u}/{id}?remove=` | write |
| `slskd_retry_download` | re-enqueue the failed transfer's `filename`/`size`, as the web UI does | write |
| `slskd_shares` (optional) | `GET /shares`: what we share | read |

Left out on purpose: uploads, chat and rooms, options/YAML, server connect/disconnect, application restart/shutdown, share rescans, and download-file deletion. A `readwrite` key can't call the admin ones anyway.

Implementation notes for the build ticket:

- Serialize search starts and enqueues in the gateway (or retry on 429): slskd allows one at a time across all MCP sessions.
- Keep the API key in a Docker secret read at boot, like the client tokens in skylight-mcp-nas `src/client-tokens.ts`, and never put it in the environment or logs.
- `encodeURIComponent` every username in a path.
