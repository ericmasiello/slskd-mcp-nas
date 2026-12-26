# slskd-mcp-nas

Runs [slskd](https://github.com/slskd/slskd) on a Synology NAS and serves it as an MCP server, so claude.ai, OpenCode and Eric's agents can search Soulseek and manage downloads from anywhere, at `https://slskd.<tailnet>.ts.net/mcp`, behind a GitHub sign-in limited to one account.

```
client (claude.ai, OpenCode)
  ─► ts        Tailscale Funnel, public HTTPS on 443        ─► 127.0.0.1:8000
  ─► auth      mcp-auth-proxy, GitHub sign-in (one account)  ─► 127.0.0.1:8001/mcp, with its own client token
  ─► gateway   our slskd server (src/server.ts): checks the client token, ten slskd_ tools
  ─► slskd     http://slskd:5030 on the project network, readwrite API key

Soulseek peers ─► NAS TCP 50300 (router forward) ─► slskd
Eric's devices ─► https://slskd.<tailnet>.ts.net:5030 (Tailscale Serve, tailnet only) ─► slskd web UI
```

`ts`, `auth` and `gateway` share the `ts` container's network namespace, as in [skylight-mcp-nas](https://github.com/ericmasiello/skylight-mcp-nas) and [ixl-nas](https://github.com/ericmasiello/ixl-nas). `slskd` runs in its own container on the project's default network: the NAS publishes only its peer port, TCP 50300, and 5030 is never on the host. The gateway refuses every `/mcp` request without a known client token, so the auth proxy sends its own in place of the user's GitHub token, and a tailnet device can't reach the tools around the GitHub sign-in.

Terms (peer, peer folder, share, downloads folder, API key, client token, …) are defined in [GLOSSARY.md](GLOSSARY.md). Decisions:

- [ADR 0001](docs/adr/0001-own-tools-over-slskd-rest.md): our own tools over slskd's REST API with a `readwrite` key, not a wrapped server or an npm client; searches and enqueues one at a time; no confirm gates.
- [ADR 0002](docs/adr/0002-slskd-off-the-ts-namespace.md): slskd stays off `ts`'s network namespace.
- Client tokens on the gateway: skylight-mcp-nas's [ADR 0003](https://github.com/ericmasiello/skylight-mcp-nas/blob/main/docs/adr/0003-client-tokens-on-the-gateway.md), copied ([src/client-tokens.ts](src/client-tokens.ts)).

## Tools

| Tool | What it does | Kind |
| --- | --- | --- |
| `slskd_status` | slskd's version, Soulseek connection and login | read |
| `slskd_search` | starts a search, waits up to `wait_seconds` (20 by default), returns ranked results grouped per peer folder | read |
| `slskd_search_results` | re-reads a search by id: later results, filters (extension, bit rate, peer), paging | read |
| `slskd_browse_user` | a peer's folders, or the files in one folder | read |
| `slskd_user_info` | a peer's presence, free slot, queue and upload slots | read |
| `slskd_downloads` | counts per state and the downloads in one group (active, queued, in progress, succeeded, failed, all) | read |
| `slskd_shares` | what the NAS shares | read |
| `slskd_download` | queues files from one peer, straight away | write |
| `slskd_cancel_download` | cancels one download, optionally removing it from the list | write |
| `slskd_retry_download` | re-queues a failed download's file and size from the same peer | write |

None asks for confirmation: Eric cancels a download afterwards if needed. Uploads, chat and rooms, settings, server connect/disconnect, restart/shutdown, share rescans and file deletion have no tool, and the `readwrite` key can't call the admin ones anyway. Results are capped: 30 files per folder, about 60 000 characters per answer, with `offset` paging.

## Pinned versions

| Component | Pin |
| --- | --- |
| slskd | `slskd/slskd:0.26.2.65534-8ae1a1af@sha256:cfe29fab…9d1d` (upstream CI's build of the audited commit `8ae1a1af`; amd64 and arm64) |
| @modelcontextprotocol/server, /node, /client | 2.4.0, 2.1.2, 2.4.0 |
| zod | 4.6.7 |
| TypeScript, @types/node | 7.0.2, 26.6.6 (type-check only) |
| Base image | `node:26.13.1-slim@sha256:e6bedef2…` (Node runs `src/*.ts` directly) |
| Tailscale | `tailscale/tailscale:v1.104.4` |
| Auth proxy | `ghcr.io/sigbit/mcp-auth-proxy:v2.10.2` |

The lockfile must come from the image's npm (11.20.0). To change a pin, edit `package.json` and regenerate:

```bash
IMG=node:26.13.1-slim@sha256:e6bedef217677b276c591795e169840edd9096dbf13f29df8ef8d1856b8820bc
rm -f package-lock.json
docker run --rm -v "$PWD:/w" -w /tmp $IMG sh -c '
  cp /w/package.json . && npm install --ignore-scripts --no-audit --no-fund >/dev/null 2>&1
  rm -rf node_modules && npm ci --ignore-scripts --no-audit >/dev/null
  cp package-lock.json /w/ && chown $(stat -c %u:%g /w) /w/package-lock.json'
```

**On an slskd upgrade:** audit the diff from `8ae1a1af`, then bump the tag and digest in `compose.yaml` (`docker buildx imagetools inspect slskd/slskd:<tag>` shows the digest and the `org.opencontainers.image.revision` label). Check the routes in [src/slskd.ts](src/slskd.ts) against the new `openapi.yml`: the tests use a fake slskd and can't catch a renamed route or field, and `smoke-test.sh` only calls `slskd_status` for real. Enqueue uses `POST /transfers/downloads/{username}`, which slskd marks obsolete; move to `/transfers/downloads/batches` when it goes.

## Develop and test locally

Use Node 26 (`nvm use` reads `.nvmrc`).

```bash
npm ci
npm run typecheck      # tsc 7, no emit
npm test               # node --test: every tool, serialization, client tokens (fake slskd, no network), drive-notify.sh's stamps
./scripts/smoke-test.sh
```

`smoke-test.sh` builds the image (the build itself runs the type-check and tests), then runs local acceptance tests 1 to 6 with dummy secrets against a real slskd container from the pinned image, offline from Soulseek (`SLSKD_NO_CONNECT`, so dummy credentials never reach the Soulseek server): exactly the ten tools listed and `slskd_status` answered by slskd; slskd and the gateway read-only as the given uid, `/music` shared read-only with hidden and `@eaDir` files filtered, the API key refused on an admin route; `/mcp` refuses no, wrong and `Basic` tokens while `/healthz` stays open, and no secret in the logs; no credential in the image, the container config or the repo, and only `slskd:50300/tcp` published; an empty secret stops either container; `npm audit` is clean. It uses `compose.local.yaml`, which disables `ts` and `auth`, publishes the gateway on `127.0.0.1:8001` and nothing of slskd. The smoke client reads its token from `GATEWAY_TOKEN`, never from the command line.

## Where things live on the NAS

| What | NAS path | In the container |
| --- | --- | --- |
| This repo, `.env` (uid/gid and paths, written by the wizard) | `/volume1/docker/slskd-mcp-nas` | |
| Secrets | `/volume1/docker/secrets/slskd` | `/run/secrets/*` |
| slskd's state: databases, logs, incomplete downloads | `/volume1/docker/slskd-mcp-nas/slskd-app` | slskd `/app` |
| The share (read-only) | `/volume1/music` | slskd `/music` |
| Finished downloads | `/volume1/homes/ericmasiello/Drive/Soulseek Downloads` | slskd `/downloads` |
| Tailscale state, auth proxy state | `ts-state/`, `auth-data/` in the repo folder | |
| `drive-notify.sh`'s stamp | `drive-notify/` in the repo folder | |

slskd and the gateway run as Eric's DSM user (`1026:100` today; the wizard reads it with `id`), so downloads are his files. slskd's config comes from Docker secrets through [slskd-secrets.sh](slskd-secrets.sh) into `SLSKD_*` variables (slskd has no `*_FILE` support); `slskd-app/slskd.yml` stays slskd's all-comments example, and remote configuration and remote file management are off. **Never copy the Mac's `slskd.yml` to the NAS:** it holds the credentials, and it would override the env vars. Share filters drop hidden files and folders (`.DS_Store`, `._*`, `.smbdelete*`, `.com.apple.timemachine*`), `@eaDir`, `#recycle`, `Thumbs.db` and `desktop.ini`.

## Downloads sync to the Mac

Finished downloads land in `/volume1/homes/ericmasiello/Drive/Soulseek Downloads`, which is in Eric's Synology Drive (My Drive), and Synology Drive Client syncs that folder to the Mac.

**Drive Server ignores files slskd writes from inside its container.** It sees changes made on the NAS host itself: a file created or just touched from an SSH shell syncs within 10 to 20 seconds, but slskd's downloads never did (the Mac's sync task stayed "folder empty"; found on v0.1.0, 2026-12-25). So [scripts/drive-notify.sh](scripts/drive-notify.sh) runs **on the host** every 5 minutes and touches whatever changed in the downloads folder since its last run. That host-side touch is what Drive notices. It reads the folder from `SLSKD_DOWNLOADS_DIR` in the project's `.env` (written by the wizard) and keeps its stamp in `drive-notify/`. Each entry it touches gets the stamp's time as its mtime, so the next run leaves it alone. The first run touches everything. A new download reaches the Mac within about 5 minutes. The script prints nothing when it works, and a `drive-notify:` line plus a non-zero exit when it fails, so DSM marks the task as failed.

**DSM task** (once; the script itself arrives with every deploy):

1. DSM → **Control Panel → Task Scheduler → Create → Scheduled Task → User-defined script**.
2. **General:** Task `slskd: tell Drive about downloads`, User **ericmasiello** (not root: the touched files stay his), Enabled.
3. **Schedule:** Run on the following days **Daily**; First run time `00:00`; Frequency **Every 5 minutes**; Last run time `23:55`.
4. **Task Settings → Run command:**

   ```sh
   bash /volume1/docker/slskd-mcp-nas/scripts/drive-notify.sh
   ```

   Optionally tick "Send run details by email" → "only when the script terminates abnormally".
5. Select the task → **Run** once, then check the Mac.

**Synology Drive Client on the Mac** (the setup that worked):

1. Install [Synology Drive Client](https://www.synology.com/en-us/support/download/DS220+?version=7.2#utilities) and sign in with server **`ds220plus.tail1057f2.ts.net`**, the full tailnet name. The bare `ds220plus` is read as a QuickConnect ID.
2. Create a **Sync Task**: on the NAS, `/home/Drive/Soulseek Downloads`; on the Mac, a local folder such as `~/Soulseek Downloads`.
3. **Advanced → untick "Enable On-demand Sync".** In on-demand (File Provider) mode the folder showed nothing.
4. Keep it a **two-way sync**, so moving a keeper out of the Mac folder also clears it on the NAS.

Nothing in the downloads folder is shared on Soulseek; move keepers into your library.

## First-time NAS setup

You need: DSM 7.2+ with **Container Manager**, **Git Server** and **Synology Drive Server** (Package Center), SSH on (Control Panel → Terminal & SNMP), and this repo **public** on GitHub (the NAS clones it over plain HTTPS; nothing in it is secret).

1. **Run the wizard on your laptop:** `scripts/nas-setup.sh`. It walks you through:
   1. SSH key login to the NAS (`ds220plus` over Tailscale by default)
   2. checking the NAS (DSM, CPU, the `docker` and `music` folders, your Drive folder, git, docker)
   3. cloning the repo into `/volume1/docker/slskd-mcp-nas`, reading your uid/gid into its `.env`, creating `slskd-app/` and `Drive/Soulseek Downloads`
   4. Tailscale: tailnet name and the tailnet policy additions (see [Tailnet policy](#tailnet-policy))
   5. a Tailscale auth key, tagged `tag:slskd`
   6. a GitHub OAuth app
   7. your Soulseek username and password (the account the Mac's slskd uses)
   8. slskd's web password (yours, or generated and shown once), a generated API key and JWT key
   9. the auth proxy's client token
   10. file ownership (sudo)

   Secrets go from a hidden prompt (or `openssl` on the laptop) straight into `/volume1/docker/secrets/slskd` on the NAS over SSH. They are never written on your laptop. Non-secret answers (NAS address, tailnet name, GitHub username) are saved in `.nas-setup.env` (gitignored). Re-running keeps existing secrets unless you choose to replace one.
2. **Router:** forward **TCP 50300 → 192.168.4.49:50300**. If it forwards to the Mac today, move it: only one machine can have it. slskd has no UPnP. If the DSM firewall is on (Control Panel → Security → Firewall), allow TCP 50300. Without the forward slskd still works, but searches and browsing get worse and firewalled peers can't be reached.
3. **Stop the Mac's slskd first** (`cd ~/Sites/slskd-local && docker compose down`): two slskd logged in to the same Soulseek account kick each other off. Optionally copy its history: `scp ~/Sites/slskd-local/app/data/*.db ericmasiello@ds220plus:/volume1/docker/slskd-mcp-nas/slskd-app/data/` (create `data/` first; same slskd commit, so no migration). Copy only `app/data/*.db`, **never `app/slskd.yml`**.
4. **Ship the first version:** `scripts/release.sh` (see below). Choose `minor` to get `v0.1.0`.
5. **Add the claude.ai connector:** Settings → Connectors → Add custom connector → URL `https://slskd.<tailnet>.ts.net/mcp` → Connect, then sign in with GitHub. Ask Claude to run `slskd_status`: it should say connected and logged in as your Soulseek user.
6. **OpenCode:** add the server (OpenCode V2 shape; in Eric's setup in `ericmasiello-skills`' two `opencode.json` files), then `/mcps`, select `slskd` and sign in with GitHub:

   ```jsonc
   "mcp": { "servers": { "slskd": { "type": "remote", "url": "https://slskd.<tailnet>.ts.net/mcp" } } }
   ```
7. **Downloads on the Mac:** create the DSM task and the Synology Drive Client sync task in [Downloads sync to the Mac](#downloads-sync-to-the-mac).
8. **Web UI:** open `https://slskd.<tailnet>.ts.net:5030` on a tailnet device and log in as `eric` with the web password.
9. **Boot-up task:** add this project's line to the DSM `Start Docker projects` task, as [After a NAS reboot](#after-a-nas-reboot) says.
10. **Retire the Mac's slskd** once tests 7 to 14 pass: leave `~/Sites/slskd-local` stopped.

## After a NAS reboot

`ts` and `slskd` come back on their own after a reboot, but containers that share `ts`'s network (`auth`, `gateway`) may not: if Docker starts one before `ts` is running, that start fails and Docker doesn't try again (skylight-mcp-nas, 2026-11-25). The DSM boot-up task that already starts skylight-mcp-nas and ixl-nas needs this project's line:

1. DSM → **Control Panel → Task Scheduler** → select `Start Docker projects` → **Edit**.
2. **Task Settings → Run command**, add the last line:

   ```sh
   sleep 90
   cd /volume1/docker/skylight-mcp-nas && /usr/local/bin/docker compose up -d
   cd /volume1/docker/ixl-nas && /usr/local/bin/docker compose up -d
   cd /volume1/docker/slskd-mcp-nas && /usr/local/bin/docker compose up -d
   ```

`docker compose up -d` starts any of the project's containers that aren't running and leaves the rest alone, so it's safe to run any time (select the task → **Run**).

By hand: `ssh -t ericmasiello@ds220plus 'cd /volume1/docker/slskd-mcp-nas && sudo /usr/local/bin/docker compose up -d'`.

## After a Docker crash

On 2026-12-25 at 20:33 Container Manager's `dockerd` (Docker 24.0.2) panicked with a nil pointer in `ProcessEvent`, after about three minutes of health checks and event forwarding timing out while the NAS was busy indexing new downloads. systemd restarted it, and with `live-restore` off the new daemon stopped every container it found running and flagged each one as manually stopped, so `restart: unless-stopped` never brought them back. All three projects were down until someone ran `docker compose up -d`. Two defences are in place:

- **`live-restore` is on** (`"live-restore": true` in `/var/packages/ContainerManager/etc/dockerd.json`, added 2026-12-25 with a `.bak-20261225` copy beside it). A crashed or restarted daemon now leaves running containers running. Check it with `sudo docker info --format '{{.LiveRestoreEnabled}}'`. A Container Manager update may rewrite that file; if it prints `false` after one, add the key back and run `sudo kill -HUP $(cat /var/run/docker.pid)`.
- **A DSM task brings projects back every 5 minutes** in case a crash happens anyway (once; DSM → **Control Panel → Task Scheduler → Create → Scheduled Task → User-defined script**):
  1. **General:** Task `Keep Docker projects up`, User **root** (Docker's socket is root-only), Enabled.
  2. **Schedule:** Daily; First run time `00:00`; Frequency **Every 5 minutes**; Last run time `23:55`.
  3. **Task Settings → Run command:**

     ```sh
     cd /volume1/docker/skylight-mcp-nas && /usr/local/bin/docker compose up -d
     cd /volume1/docker/ixl-nas && /usr/local/bin/docker compose up -d
     cd /volume1/docker/slskd-mcp-nas && /usr/local/bin/docker compose up -d
     ```

  `up -d` skips containers that are already running, so the task does nothing when all is well. It also starts a container you stopped on purpose within 5 minutes, so to keep one of these projects down, disable the task first.

## Client tokens

A client token is the secret a client sends to the gateway as `Authorization: Bearer <token>` on every `/mcp` request (skylight-mcp-nas ADR 0003). Each client has its own, as a Docker secret named `client_token_<client>`:

| Client | Secret | Sent by |
| --- | --- | --- |
| auth proxy (claude.ai, OpenCode) | `client_token_auth_proxy` | mcp-auth-proxy, from `PROXY_BEARER_TOKEN` in `proxy_token.env` (same value; the wizard writes both at once) |

The gateway reads every `client_token_*` file at start and refuses to start with none, or with one that is empty, shorter than 32 characters, or a duplicate. A request without a known token gets 401 with `WWW-Authenticate: Bearer realm="slskd-gateway"` and a `gateway: refused /mcp (missing|scheme|unknown)` log line; tokens are never logged. `/healthz` needs no token.

- **Add a client** (a headless agent on its own tailnet device): add a `client_token_<name>` secret to `compose.yaml` (top-level `secrets:` and the `gateway` service's list), a generating entry to the "Client tokens" stage of `scripts/nas-setup.sh`, its name to the ownership stage, and to `REQUIRED_SECRETS` in `scripts/deploy.sh`; give its device a tag and a grant to `tag:slskd` `tcp:8001` (as skylight-mcp-nas does for ixl-nas). Then run the wizard and redeploy.
- **Revoke a client:** delete its file in `/volume1/docker/secrets/slskd`, remove it from `compose.yaml`, the wizard and `deploy.sh`, and redeploy.

## Tailnet policy

The full policy is in skylight-mcp-nas's README; ixl-nas adds its entries. This project adds only these, at <https://login.tailscale.com/admin/acls/file>. **Keep every skylight and ixl-nas entry:**

```hujson
"tagOwners": {
  // …tag:skylight and tag:ixl-nas stay…
  "tag:slskd": ["autogroup:admin"],
},
"grants": [
  // …skylight-mcp-nas's and ixl-nas's grants stay…
  // The MCP URL over the tailnet (OpenCode on the laptop) and the slskd web UI.
  {"src": ["autogroup:member"], "dst": ["tag:slskd"], "ip": ["tcp:443", "tcp:5030"]},
],
// The existing Funnel entry gains tag:slskd.
"nodeAttrs": [{"target": ["tag:skylight", "tag:ixl-nas", "tag:slskd"], "attr": ["funnel"]}],
"tests": [
  // …skylight-mcp-nas's and ixl-nas's tests stay…
  {"src": "<your login email>", "accept": ["tag:slskd:443", "tag:slskd:5030"], "deny": ["tag:slskd:8000", "tag:slskd:8001"]},
  {"src": "tag:ixl-nas", "deny": ["tag:slskd:443", "tag:slskd:8001"]},
],
```

- **No grant to `tag:slskd` `tcp:8001` yet.** With `TS_USERSPACE=true`, Tailscale forwards inbound tailnet TCP to `127.0.0.1:<port>`, so an open 8001 would reach `/mcp` without the GitHub sign-in (the client token still guards it). Open it to one tagged device per headless client when one is added.
- **5030 is Tailscale Serve, not slskd directly:** `ts-config/serve.json` serves HTTPS on 5030 and proxies to `http://slskd:5030`, with Funnel only on 443. The web UI is never public.
- **Why Funnel targets the tag:** tagged devices are not in `autogroup:member`, so only this attribute lets Funnel serve `slskd`. If the save drops it, claude.ai can't connect.
- The admin console refuses to save a policy whose `tests` fail.

## Shipping a change

After a change is on `main`:

1. `git checkout main && git pull`, then `git push origin main` if you committed locally; `release.sh` refuses to run until `main` matches GitHub.
2. `scripts/release.sh`. It refuses unless `main` is clean and matches `origin/main`, runs the smoke test, shows the commits since the last tag and asks patch, minor or major, pushes the tag, then deploys it with `scripts/deploy.sh` (sudo on the NAS asks for your DSM password once). `deploy.sh` stops before touching anything if a secret file is missing, rebuilds, and waits up to 3 minutes each for the gateway and slskd to report healthy.
3. Check that claude.ai still lists the ten slskd tools.

Use **patch** for fixes and pin bumps, **minor** for new behavior, **major** for anything that needs a new setup step.

## Rollback

- **Previous version:** `scripts/deploy.sh <previous tag>`. Both scripts print the exact command after a deploy. `slskd-app/`, `auth-data/` and the downloads are kept.
- **Take the MCP URL off the internet now:** `ssh ericmasiello@ds220plus 'sudo /usr/local/bin/docker exec slskd-mcp-nas-ts-1 tailscale funnel reset'` (this also drops the tailnet web UI until the next `ts` restart).
- **Stop everything:** `ssh -t ericmasiello@ds220plus 'cd /volume1/docker/slskd-mcp-nas && sudo /usr/local/bin/docker compose down'`, then remove the claude.ai connector. To go back to the Mac, move the router forward back and start `~/Sites/slskd-local`.

## Rotation

Run `scripts/nas-setup.sh` again, replace the secret at its stage, then `scripts/deploy.sh <current tag>`:

- **Soulseek password:** change it in slskd's web UI or another client first, then replace `slsk_password`.
- **slskd web password, API key, JWT key:** replace and redeploy. A new API key reaches slskd and the gateway together (one file, both containers restart). A new JWT key signs out web UI sessions.
- **GitHub client secret:** regenerate it in GitHub, replace `proxy.env`, redeploy. Deleting `auth-data/` invalidates every issued OAuth token.
- **Client tokens:** replace at the "Client tokens" stage; the auth proxy's two files are rewritten together.
- **Tailscale key:** only needed on first join; later starts use `ts-state/`.

## Acceptance tests

| # | Test | Where |
| --- | --- | --- |
| 1 to 6 | `./scripts/smoke-test.sh` (see [Develop and test locally](#develop-and-test-locally)) | laptop (passes) |
| 7 | `curl -i https://slskd.<tailnet>.ts.net/mcp` from off the tailnet → 401; `curl https://slskd.<tailnet>.ts.net/.well-known/oauth-protected-resource` → 200 JSON | phone off Wi-Fi |
| 8 | GitHub sign-in: your account gets in, another account is refused | browser |
| 9 | claude.ai: `slskd_status` says connected and logged in as your Soulseek user; `slskd_shares` shows `music` with your library's file count | claude.ai |
| 10 | **Web UI over the tailnet:** `https://slskd.<tailnet>.ts.net:5030` shows slskd's login on the laptop; times out from a phone with Tailscale off | laptop, phone |
| 11 | **Peer port:** slskd's web UI → System shows the listen port reachable, or <https://www.yougetsignal.com/tools/open-ports/> with your public IP and 50300 → open | browser |
| 12 | **A real download:** in claude.ai, search for something small, download one file; `slskd_downloads` shows it succeeded; within about 5 minutes it appears in `~/Soulseek Downloads` on the Mac via Synology Drive (the DSM task's touch), owned by you | claude.ai, Mac |
| 13 | OpenCode: `/mcps` lists the ten `slskd` tools over the tailnet | laptop |
| 14 | **Bypass closed:** `curl -m 5 http://slskd:8001/healthz` and `curl -m 5 http://slskd:8000/` from the laptop → timeout | laptop |
| 15 | **After a reboot:** the boot-up task brings `auth` and `gateway` back; test 9 passes | NAS |

## Verified and not yet verified

- **Verified locally (2026-12-24):** the gateway serves exactly the ten tools on Node 26 from a read-only container; every tool against a fake slskd, including ranking, filters, caps, serialization (no 429 with three concurrent searches and three enqueues), client-token refusal and startup refusal; against the real pinned slskd (offline from Soulseek): `slskd_status` answered, slskd healthy read-only as a non-root uid with `/.net` as an exec tmpfs, `/music` shared read-only with hidden and `@eaDir` files filtered, the `readwrite` key refused on `PATCH /options` and given only redacted options; no secret in logs, image, container config or repo; `npm audit` clean.
- **Not yet verified (on the NAS, ticket #8):** that Tailscale Serve accepts `http://slskd:5030` as a proxy target from the config file (test 10). If it doesn't, add a tiny `socat` sidecar in `ts`'s namespace listening on `127.0.0.1:5031` and forwarding to `slskd:5030`, and point the 5030 handler at `http://127.0.0.1:5031`. Also unverified: Btrfs under slskd's SQLite (if it misbehaves, `chattr +C` on an empty `slskd-app/`), the router forward, and a real Soulseek login.
