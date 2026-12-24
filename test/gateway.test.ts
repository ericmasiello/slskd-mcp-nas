// The gateway process (src/server.ts) as the container runs it: its secrets,
// /healthz, and a call through to a fake slskd. Nothing here touches the network.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { API_KEY, startFakeSlskd, type FakeSlskd } from './fake-slskd.ts';

const GATEWAY_PORT = 18_801;
const url = new URL(`http://127.0.0.1:${GATEWAY_PORT}/mcp`);
const TOKEN = 'test-token-auth-proxy-0000000000000000';

let slskd: FakeSlskd;
let gateway: ChildProcess;
let log = '';

function secretsDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-secrets-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

function startGateway(port: number, dir: string, slskdUrl: string): ChildProcess {
  return spawn(process.execPath, ['src/server.ts'], {
    env: { PATH: process.env.PATH, GATEWAY_PORT: String(port), GATEWAY_SECRETS_DIR: dir, SLSKD_URL: slskdUrl },
    stdio: ['ignore', 'inherit', 'pipe'],
  });
}

before(async () => {
  slskd = await startFakeSlskd();
  gateway = startGateway(GATEWAY_PORT, secretsDir({ client_token_auth_proxy: `${TOKEN}\n`, slskd_api_key: `${API_KEY}\n` }), slskd.url);
  await new Promise<void>((resolve, reject) => {
    gateway.stderr?.on('data', (chunk: Buffer) => {
      log += chunk.toString();
      if (log.includes('gateway: listening')) resolve();
    });
    gateway.once('exit', (code) => reject(new Error(`gateway exited with ${code}: ${log}`)));
  });
});

after(async () => {
  gateway.kill();
  await slskd.close();
});

test('/healthz needs no token; other paths are 404', async () => {
  const res = await fetch(new URL('/healthz', url));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'ok\n');
  assert.equal((await fetch(new URL('/', url))).status, 404);
});

test('calls slskd with the API key from its secret file, which never reaches the log', async () => {
  const client = new Client({ name: 'gateway-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
  const result = await client.callTool({ name: 'slskd_status', arguments: {} });
  await client.close();
  assert.equal(result.isError, undefined);
  assert.match((result.content as { text: string }[])[0]!.text, /"loggedIn": true/);
  assert.doesNotMatch(log, new RegExp(API_KEY));
  assert.doesNotMatch(log, new RegExp(TOKEN));
});

test('a refused /mcp request is logged with its reason only', async () => {
  const res = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer test-token-nobody-000000000000000000000' } });
  assert.equal(res.status, 401);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(log, /gateway: refused \/mcp \(unknown\)/);
  assert.doesNotMatch(log, /test-token-nobody/);
});

test('slskd being down is a tool error, not a crash', async () => {
  const port = GATEWAY_PORT + 2;
  const child = startGateway(port, secretsDir({ client_token_auth_proxy: TOKEN, slskd_api_key: API_KEY }), 'http://127.0.0.1:1');
  await new Promise<void>((resolve) => child.stderr?.on('data', (c: Buffer) => c.toString().includes('listening') && resolve()));
  const client = new Client({ name: 'gateway-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
  const result = await client.callTool({ name: 'slskd_status', arguments: {} });
  await client.close();
  child.kill();
  assert.equal(result.isError, true);
  assert.match((result.content as { text: string }[])[0]!.text, /slskd unreachable/);
});

async function refusedStart(files: Record<string, string>, reason: RegExp): Promise<void> {
  const child = startGateway(GATEWAY_PORT + 1, secretsDir(files), slskd.url);
  let out = '';
  child.stderr?.on('data', (chunk: Buffer) => (out += chunk.toString()));
  const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
  assert.ok(code !== 0 && code !== null, `exited with ${code}`);
  assert.match(out, reason);
  assert.doesNotMatch(out, /gateway: listening/);
}

test('refuses to start without client token files', async () => {
  await refusedStart({ slskd_api_key: API_KEY }, /gateway: no client token files/);
});

test('refuses to start with a client token shorter than 32 characters', async () => {
  await refusedStart({ client_token_short: 'too-short-token', slskd_api_key: API_KEY }, /gateway: .*client token/);
});

test('refuses to start without the slskd API key, or with a short one', async () => {
  await refusedStart({ client_token_auth_proxy: TOKEN }, /gateway: slskd API key .* missing/);
  await refusedStart({ client_token_auth_proxy: TOKEN, slskd_api_key: 'short' }, /gateway: slskd API key/);
});
