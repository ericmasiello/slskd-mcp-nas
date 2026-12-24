# slskd stays off `ts`'s network namespace

slskd runs in its own container on the compose project's default bridge network, not with `network_mode: service:ts` like `auth` and the gateway. The NAS publishes only its peer port, TCP 50300. The gateway reaches slskd's API at `http://slskd:5030` through Docker's DNS (the `ts` container is on the same default network, so the name resolves inside its namespace), and 5030 is never published on the host. Decided in [#3](https://github.com/ericmasiello/slskd-mcp-nas/issues/3) (research on branch `research/slskd-on-nas`).

Inside `ts`'s namespace, slskd would have three problems:

1. **The tailnet would reach every slskd port.** With `TS_USERSPACE=true`, Tailscale forwards any inbound tailnet TCP connection to `127.0.0.1:<same port>`. slskd's 5030 (web UI and full API) would be open to any device the grants allow, and every caller would look like `127.0.0.1`.
2. **Blast radius.** slskd parses untrusted input from the Soulseek network all day. In the shared namespace, a compromised slskd would share loopback with the auth proxy (`:8000`) and the gateway (`:8001`).
3. **Lifecycle.** Containers in `ts`'s namespace lose their network when `ts` restarts and stay broken until they're recreated (the 2026-11-25 reboot in skylight-mcp-nas). A Tailscale upgrade shouldn't drop live transfers.

Outbound Soulseek traffic works from either place, since userspace Tailscale only handles tailnet traffic.

## Consequences

- The `ts` container has no `hostname: slskd`: Docker would put `slskd` in its `/etc/hosts`, pointing at `ts` itself, and the gateway shares that file. `TS_HOSTNAME=slskd` alone names the tailnet device.
- The web UI reaches the tailnet only through Tailscale Serve: `ts-config/serve.json` serves HTTPS on port 5030 and proxies to `http://slskd:5030`, with no Funnel on that port. Whether Serve accepts a non-loopback proxy target is checked on the NAS (README, acceptance test 10).
- The API key has no CIDR: the gateway and the Serve-proxied web UI both reach slskd from `ts`'s address, so a CIDR couldn't tell them apart. The key's `readwrite` role is what limits it (ADR 0001).
- The router forwards TCP 50300 to the NAS. slskd has no UPnP.
- `slskd` doesn't need `ts` to start, so the DSM boot-up task's ordering problem doesn't apply to it, only to `auth` and the gateway.
