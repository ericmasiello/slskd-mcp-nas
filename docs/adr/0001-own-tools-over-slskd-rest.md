# Our own tools over slskd's REST API

The slskd server is our own TypeScript code ([src/mcp.ts](../../src/mcp.ts), [src/slskd.ts](../../src/slskd.ts)): ten `slskd_` tools that call slskd's REST API with Node's `fetch` and an `X-API-Key` header, served by the same gateway shape as ixl-nas's `src/mcp.ts`. We don't wrap an existing slskd MCP server the way skylight-mcp-nas wraps `skylight-mcp`, and we don't use an npm slskd client.

Nothing could be wrapped ([#2](https://github.com/ericmasiello/slskd-mcp-nas/issues/2), research on branch `research/wrap-or-write-mcp`). No npm package is an MCP server for slskd. The GitHub projects are hobby code, almost all Python, so they can't register tools on our Node `McpServer`, and running one would mean a second runtime and a stdio child per session (what skylight-mcp-nas ADR 0001 got rid of). The only TypeScript one has no license. The npm client `slskd-client` 1.0.1 calls routes slskd doesn't have (enqueue, search cancel, directory browse) and doesn't URL-encode usernames.

slskd's API for the dozen calls we need is small: start a search and poll it, read its responses, browse a peer, read user info, list, enqueue and cancel downloads, read shares and server state. The gateway adds no dependencies beyond ixl-nas's (`@modelcontextprotocol/server`, `/node`, `zod`).

## Decisions inside this one

- **API key role `readwrite`**, never `administrator`: options, restart, shutdown and file deletion stay out of reach even if the gateway is compromised. The key is a Docker secret the gateway reads from `/run/secrets`, so it never enters the environment or a log.
- **One search start and one enqueue at a time.** slskd answers 429 to a second one while one runs, across all callers. The gateway queues its own calls one after another and retries a 429 (from the web UI) a few times.
- **No confirm gates** ([#5](https://github.com/ericmasiello/slskd-mcp-nas/issues/5)): downloads queue straight away and Eric cancels afterwards, so unattended agents can download.
- **Not offered:** uploads, chat, rooms and messages, settings and options, server connect/disconnect, restart and shutdown, share rescans, file deletion. Nothing registers them, so there's no blocklist to keep in step (unlike skylight-mcp-nas ADR 0002), and the `readwrite` key can't call the admin ones anyway.
- **Retry** has no slskd endpoint: `slskd_retry_download` re-queues the failed transfer's filename and size from the same peer, as the web UI does, and only for a finished download that didn't succeed.

## Consequences

- An slskd upgrade can rename routes or fields. On a bump, check the routes in `src/slskd.ts` against slskd's `openapi.yml` and controllers. The tests use a fake slskd, so they can't catch that; `scripts/smoke-test.sh` calls `slskd_status` against the pinned slskd image.
- Enqueue uses `POST /transfers/downloads/{username}`, which slskd marks obsolete in favour of `/transfers/downloads/batches`. 0.26.2 serves both. Move to batches when an upgrade drops it.
- Search results can hold thousands of paths, so the tools group them per peer folder, rank them and cap both count and size (`src/results.ts`).
