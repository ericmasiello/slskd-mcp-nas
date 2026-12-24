# slskd NAS hosting

Runs slskd on the Synology NAS and serves it as an MCP server, so claude.ai, OpenCode and Eric's agents can search Soulseek and manage downloads from anywhere, behind a sign-in limited to Eric.

## Soulseek

**Soulseek**:
The peer-to-peer file-sharing network slskd connects to with Eric's Soulseek account.
_Avoid_: slsk (except in env var names), the network

**Soulseek account**:
Eric's Soulseek username and password, which slskd logs in to the Soulseek network with.
_Avoid_: slskd login (that's the web login)

**Peer**:
Another Soulseek user that shares files; search results, browses and downloads are always one peer's.
_Avoid_: user (ambiguous), host, source

**Peer folder**:
One folder in one peer's share, usually one album or release. Search results are grouped by it.
_Avoid_: directory (except in slskd's API), album

**Peer port**:
TCP 50300, where other peers connect in to slskd. The router forwards it to the NAS.
_Avoid_: listen port, Soulseek port

## slskd

**slskd**:
The Soulseek client daemon that runs on the NAS in its own container, with a web UI and a REST API.
_Avoid_: Soulseek (that's the network), the server

**API key**:
slskd's secret for REST calls, role `readwrite`, which the gateway sends as `X-API-Key`. It can't change settings, restart slskd or delete files.
_Avoid_: client token (that's the gateway's), token

**Web login**:
The username and password for slskd's web UI, which is reachable over the tailnet only.
_Avoid_: Soulseek account

**Share**:
What slskd offers other peers: the NAS's `music` folder, read-only, minus hidden and system files.
_Avoid_: library (Eric's collection on the Mac), upload folder

**Downloads folder**:
`Soulseek Downloads` in Eric's Synology Drive, where finished downloads land; Synology Drive syncs it to the Mac. It's outside the share, so nothing is shared until Eric moves it into his library.
_Avoid_: inbox, incoming

**Search**:
One query slskd sends to the Soulseek network. It runs in the background and gathers responses until 15 s after the last one; slskd keeps it, by id, for 7 days.
_Avoid_: lookup, query (alone)

**Download**:
One file slskd fetches from one peer. It's queued, in progress, or finished: succeeded, or failed (errored, rejected, timed out or cancelled).
_Avoid_: transfer (except in slskd's API), job

**Retry**:
Queuing a failed download's file again from the same peer; slskd has no retry of its own.

## Tools

**Tool**:
One named action the slskd server offers to clients.
_Avoid_: command, function, endpoint

**Read tool**:
A tool that changes nothing: status, search, search results, browse, user info, downloads, shares. A search reaches the Soulseek network but changes nothing on the NAS.

**Write tool**:
A tool that changes what slskd downloads: download, cancel, retry. None asks for confirmation.

## Hosting

**slskd server**:
The ten slskd tools over Streamable HTTP, our own code (ADR 0001).
_Avoid_: slskd MCP, wrapper

**Gateway**:
The process that serves the slskd server at `/mcp`, checks client tokens and calls slskd's REST API.
_Avoid_: bridge, proxy

**Auth proxy**:
The gatekeeper in front of the gateway that lets in only Eric's GitHub account.
_Avoid_: login, OAuth server

## Clients

**Client**:
An app that uses the slskd server, such as claude.ai, OpenCode or one of Eric's agents.
_Avoid_: connector, host

**Client token**:
The secret a client sends to the gateway on every request; each client has its own, so one can be revoked without the others. Today only the auth proxy has one.
_Avoid_: API key, password

**Connector**:
claude.ai's saved entry for the slskd server's URL, where Eric signs in and switches individual tools on or off.
_Avoid_: integration, plugin
