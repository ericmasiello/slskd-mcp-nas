# Running slskd on the Synology NAS

Research for [#3](https://github.com/ericmasiello/slskd-mcp-nas/issues/3): image, user and folders, the Soulseek peer port, how the gateway reaches slskd, configuring slskd from env vars and secrets, and which data has to persist.

Sources: the audited slskd checkout at `~/Sites/slskd-src/repo` (commit `8ae1a1af`, `git describe` = `0.26.2-493-g8ae1a1a`), its `docs/`, `Dockerfile`, `src/slskd/Core/Options.cs`, `src/slskd/Program.cs` and `src/slskd/Common/Configuration/EnvironmentVariableConfigurationSource.cs`. Also Docker Hub's `slskd/slskd` tag API, Tailscale's [userspace networking KB](https://tailscale.com/kb/1112/userspace-networking) and `wgengine/netstack/netstack.go` at v1.104.4, and the two reference repos (`skylight-mcp-nas`, `ixl-nas`).

## Recommendation

- **Image:** the official `slskd/slskd:0.26.2.65534-8ae1a1af` pinned by digest. Upstream CI built it from the exact commit that was audited, so there's nothing to build on the NAS.
- **Network:** slskd runs on the compose project's default bridge network, **not** in `ts`'s namespace. It publishes `50300/tcp` on the NAS and nothing else. `ts`, `auth` and the gateway share `ts`'s namespace as in the reference repos.
- **API access:** the gateway calls `http://slskd:5030` through Docker's DNS. The `ts` container is on the same default network, so the name resolves inside its namespace.
- **Secrets:** they reach slskd as `SLSKD_*` env vars, set by a small wrapper entrypoint that reads Docker secret files. slskd has no `*_FILE` support. `slskd.yml` stays untouched (comments only).
- **Data:** a bind-mounted `/app` (databases, logs, incomplete downloads) owned by the container's uid.
- **For Eric:** a router port forward, TCP 50300 → `192.168.4.49:50300`.

## (a) Image: rebuild on the NAS, or pin the official image

The Mac's `slskd-local:audited` image is **arm64** (`docker image inspect` → `arm64`; `build.log` shows `COPY --from=publish /slskd/dist/linux/arm64`), so it can't be copied to an x86_64 NAS.

Docker Hub publishes a canary for every merge to master. One tag matches the audited commit exactly:

| Tag | Digest (manifest list) | Archs |
|---|---|---|
| `0.26.2.65534-8ae1a1af` | `sha256:cfe29faba5745fcd29d3c908b9f53923182aecb33e2bc388c6f2e2417f7b9d1d` | amd64, arm64, arm/v7 |

`docker buildx imagetools inspect` on that digest shows `org.opencontainers.image.revision=8ae1a1af` and `version=0.26.2.65534+8ae1a1af` for every arch. CI sets `REVISION=$(git rev-parse --short HEAD)` (`.github/workflows/ci.yml:135`). The latest *release* is 0.26.2 (Oct 2026), 493 commits behind the audited tree, so the release tag would run code nobody audited.

| | Pin official canary by digest (recommended) | Rebuild on the NAS from pinned commit `8ae1a1af` |
|---|---|---|
| What you trust | The audited source, plus upstream's CI and base images | The audited source; you build it yourself, from the same base images |
| NAS work | A ~100 MB pull | Pulls `node:22-alpine` and `mcr.microsoft.com/dotnet/sdk:10.0-noble` (~1 GB+), runs `npm ci`, the web build and tests, then `dotnet build` and a ReadyToRun single-file publish |
| Build time | none | The web stage alone took 172 s on the Mac (Apple silicon, `build.log` step #17). Expect it to take several times longer on a NAS Celeron/Ryzen, and the dotnet SDK needs 2+ GB RAM. Measure it before committing to this |
| Repo shape | `image: slskd/slskd@sha256:…` | Needs the slskd source on the NAS (a submodule or a second clone at a pinned SHA) and a `build:` context outside this repo |
| Upgrades | Audit the diff, then bump tag and digest | Audit the diff, bump the SHA, rebuild |

The Dockerfile already cross-compiles (`FROM --platform=$BUILDPLATFORM` for the web and publish stages). If Eric wants a self-built image without building on the NAS, the Mac can run `docker buildx build --platform linux/amd64` and send the result with `docker save | ssh … docker load`. That breaks the reference repos' "deploy builds on the NAS" flow, so it isn't the default.

**Confirming the NAS arch** (read-only commands): `uname -m` (expect `x86_64`), `docker info --format '{{.Architecture}}'`, or `grep -E '^(unique|synobios)=' /etc.defaults/synoinfo.conf` for the platform name. DSM → Control Panel → Info Center also shows the CPU. Either way the manifest list covers amd64 and arm64.

## (b) User and folder ownership

The image's entrypoint (identical in the official image, which comes from the same commit) supports three modes: `user:` (never root, no chown), `PUID`/`PGID` (starts as root, `usermod`s, chowns `/app`, then drops privileges with gosu), or root. slskd's own docs call `user:` "objectively superior" (`docs/docker.md`). In `user:` mode the entrypoint exits if `/app` isn't writable and prints the `chown` to run.

- Use `user: "${SLSKD_UID}:${SLSKD_GID}"`, set to **Eric's DSM uid/gid**, not the reference repos' 1000. Downloads are files Eric will open over SMB or move to the Mac, and files owned by his account avoid permission trouble. On DSM the first user is usually uid 1026, group `users` = 100. Check with `id ericmasiello` on the NAS, and let `nas-setup.sh` write both values to `.env`.
- Folders, created by `nas-setup.sh` and chowned to that uid:gid with sudo, as skylight's stage 9 does:
  - `/volume1/docker/slskd-mcp-nas/slskd-app` → `/app`, mode 700
  - downloads → `/downloads`. The location (under the project folder, or a DSM shared folder like `/volume1/music/slskd`) depends on how downloads reach the Mac, which is still open
  - shares → `/music/...`, mounted `:ro`. The uid only needs read access
  - the slskd secret files in `/volume1/docker/secrets/slskd-mcp-nas/`, chowned to the slskd uid with mode 400. File-based compose secrets are bind mounts and keep host ownership, as in skylight
- `SLSKD_UMASK` defaults to `0022` (files 644): world-readable but writable only by Eric.
- Filesystem: `docs/system_requirements.md` lists Btrfs (the usual Synology volume format) as "might work but complaints will be ignored". Many Synology slskd users run it this way, and SQLite on Btrfs works. If it causes trouble, `chattr +C` on the empty `slskd-app` folder turns off copy-on-write for the databases.

## (c) Peer port 50300 and whether slskd can live in `ts`'s namespace

**Is inbound needed?** It isn't strictly needed, but slskd works much worse without it. slskd's docs: "configuring the listen port and port forwarding ensures full connectivity with other clients, including those without a correctly configured listening port. Symptoms of a misconfigured listen port include poor search results and the inability to browse or retrieve user information for some users" (`docs/config.md`, *Listen IP Address and Port*). The server connection (`vps.slsknet.org:2271` by default, `Options.cs:1717/1727`) and connections to reachable peers are outbound. Peers that are themselves firewalled can't connect in either direction, and you can't upload to them or browse them.

**What Eric does:** a router port forward, **TCP 50300 → 192.168.4.49:50300**. If the router forwards 50300 to the Mac today, move it at cutover (the Mac and the NAS can't both have it). slskd has no UPnP/NAT-PMP code (grepping the source finds nothing), so router UPnP is irrelevant to slskd and can stay off. If the DSM firewall is on, allow TCP 50300.

**Can slskd share `ts`'s namespace (userspace mode)?** For outbound, yes. Userspace tailscaled doesn't create a tun device or change routes, so all non-tailnet traffic leaves through the `ts` container's normal bridge interface. ixl-nas relies on this: "Calls to IXL, Google, Gmail, Sentry and healthchecks.io go out directly" (ixl-nas README). Inbound 50300 would also work, with `ports: ["50300:50300"]` on the `ts` service (a container with `network_mode: service:ts` can't publish ports itself). **It's still the wrong place for slskd:**

1. **The tailnet can reach every slskd port.** In userspace mode, netstack forwards any inbound tailnet TCP connection to the node's IP on to `127.0.0.1:<same port>` (`wgengine/netstack/netstack.go` v1.104.4, the `case isTailscaleIP: dialIP = ipv4Loopback` branch). skylight-mcp-nas relies on exactly this to give ixl-nas `skylight:8001`. In the shared namespace, slskd's 5030 (web UI + full API) is open to any tailnet device the grants allow, and every such caller shows up to slskd as `127.0.0.1`. slskd's per-key CIDR filter then can't tell the gateway apart from a tailnet device.
2. **Blast radius.** slskd parses untrusted input from the open Soulseek network all day. In `ts`'s namespace, if slskd were compromised it would sit on the same loopback as the auth proxy (`:8000`) and the gateway (`:8001`).
3. **Lifecycle.** Containers with `network_mode: service:ts` lose their network when `ts` is recreated or restarts, and stay broken until they're recreated too. A Tailscale upgrade shouldn't drop live Soulseek transfers and the distributed-network position.

So slskd gets its own place on the bridge network, and only the gateway (with `auth`) shares `ts`'s namespace.

## (d) How the gateway reaches slskd's HTTP API

| Layout | Gateway → slskd |
|---|---|
| **Recommended:** slskd on the default bridge network | `http://slskd:5030`. The `ts` container joins the project's default network, so containers in its namespace use Docker's embedded DNS (`127.0.0.11`) and resolve `slskd`. This traffic is plain HTTP on a private Docker bridge, not over the tailnet, so it doesn't need `TS_OUTBOUND_HTTP_PROXY_LISTEN` (that proxy is only for reaching *tailnet* devices from userspace mode) |
| slskd inside `ts`'s namespace | `http://127.0.0.1:5030`, with the tailnet exposure from (c) |

Don't publish 5030 or 5031 on the host. For more protection, give the default network a fixed subnet and add `cidr=` to the API key (see (e)). Pick a subnet that doesn't collide with existing Docker networks (`docker network inspect` on the NAS).

If the web UI is wanted over the tailnet (an open question in the map), add a tailnet-only (non-Funnel) handler to `ts-config/serve.json` that proxies to `http://slskd:5030`, so `tailscale serve` controls the exposure. Check on the NAS that Serve accepts a non-localhost proxy target before relying on it. If the UI isn't wanted, set `SLSKD_HEADLESS=true` (the API keeps working, `docs/config.md` *Headless Mode*).

## (e) Configuring slskd from env vars and secrets

**Load order** (`Program.cs` `AddConfigurationProviders`): defaults → `SLSKD_*` env vars → `/app/slskd.yml` → command line → the runtime overlay. **The YAML file beats env vars.** If `slskd.yml` is missing, slskd copies `config/slskd.example.yml` there (`RecreateConfigurationFileIfMissing`). That file is all comments, so env vars stay in effect. Keep `SLSKD_REMOTE_CONFIGURATION=false` (also the default) so neither the UI nor the API can write YAML that would override them.

**Env mapping:** each option has an `[EnvironmentVariable("X")]` attribute, read as `SLSKD_X`. Array options split on `;` (`EnvironmentVariableConfigurationSource.cs`). The provider only calls `Environment.GetEnvironmentVariable(Prefix + name)`. **No `*_FILE` variant exists** (grepping `src/slskd` for `_FILE` finds only unrelated option names). Secrets therefore need one of:

1. **A wrapper entrypoint (recommended):** a script mounted read-only that reads `/run/secrets/*` into `SLSKD_*` and `exec`s the image's own `/entrypoint.sh`. It needs no image build and matches the reference repos' "Docker secrets read by `entrypoint.sh`". The gateway reads the same `slskd_api_key` secret file, so there's one copy of the key.
2. `env_file:` from the NAS secrets folder (the reference repos do this for `ts` and `auth`). It's simpler, but the key then sits both in `slskd.env` and in the gateway's secret, and the values show in `docker inspect`.

| Setting | Env var | Value |
|---|---|---|
| Soulseek username / password | `SLSKD_SLSK_USERNAME`, `SLSKD_SLSK_PASSWORD` | secrets `slsk_username`, `slsk_password` (Eric's existing account) |
| Web UI login | `SLSKD_USERNAME`, `SLSKD_PASSWORD` | `SLSKD_USERNAME` plain; password from secret `slskd_web_password`. **The default is `slskd`/`slskd`**, so always set these |
| API key for the gateway | `SLSKD_API_KEY` | `role=<Role>;cidr=<subnet>;<key>` or just `<key>` (16–255 chars, `Options.cs` validation). Role defaults to `Administrator`. Roles are `ReadOnly`, `ReadWrite`, `Administrator` (`Role.cs`). Choose the narrowest role the gateway's tools need (ticket #2) |
| JWT signing key | `SLSKD_JWT_KEY` | random, ≥16 chars, from a secret. Keeps UI sessions valid across restarts. Only matters if the UI is on |
| Remote config | `SLSKD_REMOTE_CONFIGURATION` | `false` |
| Remote file management | `SLSKD_REMOTE_FILE_MANAGEMENT` | `false` (default). Stops API callers deleting files in downloads/incomplete |
| Directories | `SLSKD_DOWNLOADS_DIR`, `SLSKD_INCOMPLETE_DIR`, `SLSKD_SHARED_DIR` | `/downloads`, default `/app/incomplete`, `/music/...;...` |
| HTTPS | `SLSKD_NO_HTTPS` | `true`. Internal-only traffic, which skips the self-signed cert generated on every start |
| Peer port | `SLSKD_SLSK_LISTEN_PORT` | `50300` (the image's default) |
| Misc | `SLSKD_NO_VERSION_CHECK=true`, `SLSKD_HEADLESS` | as decided |

Shared directories need more than a path list (for example aliases or exclusions)? `SLSKD_SHARED_DIR` takes only `;`-separated paths. What to share on the NAS is Eric's call.

## (f) Data that must persist, and moving the Mac's

`SLSKD_APP_DIR=/app` holds everything stateful: `data/` (SQLite: `transfers.db`, `search.db`, `events.db`, `messaging.db`, a shares backup `shares.local.bak.db`, `browse.cache`, `backups/` for pre-migration copies), `logs/`, `incomplete/` (the default incomplete dir) and the auto-created `slskd.yml`. On the Mac: 5.3 MB data, 220 KB logs, 33 MB incomplete. Bind-mount `/app`. The image's entrypoint warns at startup when it isn't a mount.

**Copying from the Mac** is possible and low-stakes. The NAS runs the same commit, so no migration happens on first start (`docs/migrations.md`; any migration backs up first). Procedure: `docker compose down` on the Mac (a clean stop checkpoints the `-wal` file), then copy `app/data/*.db` (with any leftover `-wal`/`-shm`) into the NAS `slskd-app/data/`, then chown. **Never copy `app/slskd.yml`.** It holds the credentials, and on the NAS it would override the env vars. Transfer history points to container paths like `/downloads/...`. Those entries only resolve if the files move too, and are harmless otherwise. The shares database is rebuilt by the startup scan anyway. Starting fresh loses only search and transfer history. Whether to copy is the map's open "moving the state over" question.

**Read-only root:** the image is a .NET single-file publish with `IncludeNativeLibrariesForSelfExtract=true` (`bin/publish`) and sets `DOTNET_BUNDLE_EXTRACT_BASE_DIR=/.net`. With `read_only: true` it therefore needs `tmpfs` at `/.net` and `/tmp`. Verify this on the first deploy.

## Draft compose snippet

```yaml
services:
  ts:        # as skylight/ixl: TS_USERSPACE=true, serve.json Funnel 443 → 127.0.0.1:8000
    image: tailscale/tailscale:v1.104.4
    # ...unchanged; stays on the default network, which is how slskd:5030 resolves
  auth:      # as skylight/ixl, network_mode: service:ts → http://127.0.0.1:8001
  gateway:
    build: .
    network_mode: service:ts
    depends_on: [ts, slskd]
    read_only: true
    tmpfs: [/tmp]
    environment:
      - SLSKD_URL=http://slskd:5030
    secrets: [slskd_api_key, client_token_auth_proxy]

  slskd:
    # 0.26.2.65534-8ae1a1af = the audited commit 8ae1a1af
    image: slskd/slskd@sha256:cfe29faba5745fcd29d3c908b9f53923182aecb33e2bc388c6f2e2417f7b9d1d
    user: "${SLSKD_UID:?}:${SLSKD_GID:?}"     # Eric's DSM uid/gid, written by nas-setup.sh
    read_only: true
    tmpfs: [/tmp, /.net]                       # .NET single-file extraction dir
    ports:
      - "50300:50300/tcp"                      # Soulseek peers; router forwards TCP 50300 here
    entrypoint: ["/usr/bin/tini", "--", "/slskd-secrets.sh"]
    command: ["./slskd"]
    environment:
      - SLSKD_REMOTE_CONFIGURATION=false
      - SLSKD_REMOTE_FILE_MANAGEMENT=false
      - SLSKD_NO_HTTPS=true
      - SLSKD_NO_VERSION_CHECK=true
      - SLSKD_USERNAME=eric
      - SLSKD_DOWNLOADS_DIR=/downloads
      - SLSKD_SHARED_DIR=/music              # what to share: Eric decides
    secrets: [slsk_username, slsk_password, slskd_web_password, slskd_api_key, slskd_jwt_key]
    volumes:
      - ./slskd-secrets.sh:/slskd-secrets.sh:ro
      - ./slskd-app:/app
      - ./downloads:/downloads               # or a DSM shared folder; open question
      # - /volume1/<share>:/music:ro
    restart: unless-stopped

secrets:
  slsk_username:      { file: "${SECRETS_DIR:-/volume1/docker/secrets/slskd-mcp-nas}/slsk_username" }
  slsk_password:      { file: "${SECRETS_DIR:-/volume1/docker/secrets/slskd-mcp-nas}/slsk_password" }
  slskd_web_password: { file: "${SECRETS_DIR:-/volume1/docker/secrets/slskd-mcp-nas}/slskd_web_password" }
  slskd_api_key:      { file: "${SECRETS_DIR:-/volume1/docker/secrets/slskd-mcp-nas}/slskd_api_key" }
  slskd_jwt_key:      { file: "${SECRETS_DIR:-/volume1/docker/secrets/slskd-mcp-nas}/slskd_jwt_key" }
```

`slskd-secrets.sh` (the image has bash):

```bash
#!/bin/bash
# Reads Docker secret files into the SLSKD_* variables slskd reads (it has no
# *_FILE support), then hands over to the image's own entrypoint.
set -eu
s() { [ -s "/run/secrets/$1" ] || { echo "slskd-secrets: /run/secrets/$1 missing or empty" >&2; exit 1; }; cat "/run/secrets/$1"; }
export SLSKD_SLSK_USERNAME="$(s slsk_username)"
export SLSKD_SLSK_PASSWORD="$(s slsk_password)"
export SLSKD_PASSWORD="$(s slskd_web_password)"
export SLSKD_API_KEY="$(s slskd_api_key)"   # optionally "role=ReadWrite;cidr=<subnet>;" + key
export SLSKD_JWT_KEY="$(s slskd_jwt_key)"
exec /entrypoint.sh "$@"
```

The image's healthcheck (`wget http://localhost:${SLSKD_HTTP_PORT}/health`) still works, so `deploy.sh` can wait for `slskd` to be healthy as it does for the gateway. Note the image's `--start-period=60m`: Docker reports `starting` until the first successful probe, which happens within about 60 s.

## Open questions for Eric

1. Is TCP 50300 forwarded on the router today, and to the Mac? It has to point at `192.168.4.49` once the NAS takes over.
2. What does the NAS share on Soulseek, and where do downloads land (project folder vs a DSM shared folder)? This ties to "how downloads reach the Mac".
3. Copy the Mac's `app/data` history over, or start fresh?
4. Web UI on the tailnet (via Serve) or headless?
