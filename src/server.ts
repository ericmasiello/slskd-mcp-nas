// The gateway: one long-lived process serving the slskd MCP server over
// Streamable HTTP. It binds loopback by default and does no Origin checks.
// Every /mcp request must carry a client token (skylight-mcp-nas's ADR 0003):
// the auth proxy sends its own for claude.ai and OpenCode, so a tailnet device
// can't reach the tools around the GitHub sign-in. slskd itself runs in its
// own container (ADR 0002), reached at SLSKD_URL with the readwrite API key.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { loadClientTokens, type ClientTokens } from './client-tokens.ts';
import { mcpEndpoint } from './mcp.ts';
import { Slskd } from './slskd.ts';

const host = process.env.GATEWAY_HOST ?? '127.0.0.1';
const port = Number(process.env.GATEWAY_PORT ?? 8001);
const secretsDir = process.env.GATEWAY_SECRETS_DIR ?? '/run/secrets';
const slskdUrl = process.env.SLSKD_URL ?? 'http://slskd:5030';

function fail(message: string): never {
  console.error(`gateway: ${message}`);
  process.exit(1);
}

// Read straight from the secret files, not through the entrypoint, so the
// tokens and the API key never enter the environment.
let tokens: ClientTokens;
try {
  tokens = loadClientTokens(secretsDir);
} catch (error) {
  fail((error as Error).message);
}
let apiKey = '';
try {
  apiKey = readFileSync(join(secretsDir, 'slskd_api_key'), 'utf8').replace(/\r?\n$/, '');
} catch {
  // reported below
}
if (apiKey.length < 16) fail(`slskd API key ${join(secretsDir, 'slskd_api_key')} is missing, empty or shorter than 16 characters`);
console.error(`gateway: client tokens for ${tokens.clients.join(', ')}; slskd at ${slskdUrl}`);

const endpoint = mcpEndpoint({
  slskd: new Slskd({ url: slskdUrl, apiKey }),
  tokens,
  ...(process.env.SLSKD_POLL_MS ? { pollMs: Number(process.env.SLSKD_POLL_MS) } : {}),
});

const server = createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://gateway').pathname;
  if (path === '/mcp') {
    endpoint.handle(req, res);
  } else if (path === '/healthz' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n');
  } else {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found\n');
  }
});

server.listen(port, host, () => {
  console.error(`gateway: listening on http://${host}:${port}/mcp`);
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.close();
    void endpoint.close().finally(() => process.exit(0));
  });
}
