// The ten slskd_ tools end to end: an MCP client over HTTP, the client-token
// check, and a fake slskd. Nothing here touches the network.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { loadClientTokens } from '../src/client-tokens.ts';
import { TOOL_NAMES, mcpEndpoint } from '../src/mcp.ts';
import { MAX_FILES_PER_FOLDER } from '../src/results.ts';
import { Slskd } from '../src/slskd.ts';
import { API_KEY, startFakeSlskd, type FakeSlskd } from './fake-slskd.ts';

const TOKEN = 'test-token-auth-proxy-0000000000000000';
let slskd: FakeSlskd;
let gateway: Server;
let url: URL;

before(async () => {
  slskd = await startFakeSlskd();
  const dir = mkdtempSync(join(tmpdir(), 'mcp-tokens-'));
  writeFileSync(join(dir, 'client_token_auth_proxy'), `${TOKEN}\n`);
  const endpoint = mcpEndpoint({
    slskd: new Slskd({ url: slskd.url, apiKey: API_KEY, busyRetryMs: 10 }),
    tokens: loadClientTokens(dir),
    pollMs: 10,
  });
  gateway = createServer((req, res) => {
    if (req.url === '/mcp') return endpoint.handle(req, res);
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  url = new URL(`http://127.0.0.1:${(gateway.address() as AddressInfo).port}/mcp`);
});

after(async () => {
  gateway.close();
  await slskd.close();
  // Every route the tools may call; anything else (uploads, options,
  // application, shares rescan, deletes of files) must never be requested.
  const allowed = [
    /^GET \/api\/v0\/server$/,
    /^GET \/api\/v0\/application\/version$/,
    /^POST \/api\/v0\/searches$/,
    /^GET \/api\/v0\/searches\/[^/]+(\/responses)?$/,
    /^GET \/api\/v0\/users\/[^/]+\/(browse|info|status)$/,
    /^POST \/api\/v0\/users\/[^/]+\/directory$/,
    /^GET \/api\/v0\/transfers\/downloads(\/[^/]+\/[^/]+)?$/,
    /^POST \/api\/v0\/transfers\/downloads\/[^/]+$/,
    /^DELETE \/api\/v0\/transfers\/downloads\/[^/]+\/[^/]+\?remove=(true|false)$/,
    /^GET \/api\/v0\/shares$/,
  ];
  for (const request of slskd.requests) {
    assert.ok(allowed.some((re) => re.test(request)), `unexpected slskd call: ${request}`);
  }
});

beforeEach(() => {
  slskd.enqueued.length = 0;
  slskd.maxExclusive = 0;
  slskd.busy = 0;
  slskd.pollsToComplete = 2;
});

async function connect(token = TOKEN): Promise<Client> {
  const client = new Client({ name: 'mcp-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

/** Calls a tool on a fresh connection; the parsed JSON answer, or the error text. */
async function call(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; body: any }> {
  const client = await connect();
  try {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { type: string; text: string }[])[0]!.text;
    return result.isError ? { isError: true, body: text } : { isError: false, body: JSON.parse(text) };
  } finally {
    await client.close();
  }
}

const file = (filename: string, size: number, extra: Record<string, unknown> = {}) => ({ filename, size, ...extra });

describe('the slskd MCP server', () => {
  it('lists exactly the ten slskd_ tools, reads before writes, and nothing it must not offer', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    await client.close();
    assert.deepEqual(tools.map((t) => t.name), [...TOOL_NAMES]);
    const writes = ['slskd_download', 'slskd_cancel_download', 'slskd_retry_download'];
    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, !writes.includes(tool.name), tool.name);
      // No confirm gate: downloads queue straight away.
      assert.ok(!Object.keys(tool.inputSchema.properties ?? {}).includes('confirmToken'), `${tool.name} has a confirm gate`);
    }
    const blocked = /upload|chat|room|message|option|setting|config|restart|shutdown|rescan|scan|delete|connect|disconnect/;
    for (const tool of tools) assert.doesNotMatch(tool.name, blocked, `${tool.name} looks like a tool that is not offered`);
  });

  it('slskd_status reports the version and the Soulseek connection', async () => {
    const { body } = await call('slskd_status');
    assert.deepEqual(body, {
      version: '0.26.2.65534+8ae1a1af',
      soulseek: { state: 'Connected, LoggedIn', connected: true, loggedIn: true, username: 'fake-user', address: 'vps.slsknet.org:2271' },
    });
  });

  it('slskd_search waits for the search, groups files per peer folder and ranks free, short-queued peers first', async () => {
    slskd.responses = [
      { username: 'slow peer', fileCount: 2, hasFreeUploadSlot: false, queueLength: 40, uploadSpeed: 9_000_000, files: [file('Music\\Artist\\Album\\01.flac', 30), file('Music\\Artist\\Album\\02.flac', 31)] },
      {
        username: 'fast',
        fileCount: 3,
        hasFreeUploadSlot: true,
        queueLength: 0,
        uploadSpeed: 1_000_000,
        files: [file('D:\\share\\Album (2001)\\02.mp3', 8, { bitRate: 320 }), file('D:\\share\\Album (2001)\\01.mp3', 7, { bitRate: 320 }), file('D:\\share\\Other\\x.mp3', 5, { bitRate: 128 })],
      },
    ];
    const { body } = await call('slskd_search', { query: 'artist album', wait_seconds: 5 });
    assert.equal(body.complete, true);
    assert.match(body.searchId, /^[0-9a-f-]{36}$/);
    assert.equal(body.searchText, 'artist album');
    assert.equal(body.folderCount, 3);
    assert.deepEqual(body.folders.map((f: any) => [f.username, f.folder, f.fileCount]), [
      ['fast', 'D:\\share\\Album (2001)', 2],
      ['fast', 'D:\\share\\Other', 1],
      ['slow peer', 'Music\\Artist\\Album', 2],
    ]);
    // Full paths, sorted, ready for slskd_download.
    assert.deepEqual(body.folders[0].files, [
      { filename: 'D:\\share\\Album (2001)\\01.mp3', size: 7, extension: 'mp3', bitRate: 320 },
      { filename: 'D:\\share\\Album (2001)\\02.mp3', size: 8, extension: 'mp3', bitRate: 320 },
    ]);
    assert.equal(body.folders[0].totalSize, 15);
  });

  it('slskd_search answers with what has arrived when the wait runs out', async () => {
    slskd.pollsToComplete = 1_000;
    const { body } = await call('slskd_search', { query: 'slow', wait_seconds: 0 });
    assert.equal(body.complete, false);
    assert.equal(body.state, 'InProgress');
    assert.deepEqual(body.folders, []);
  });

  it('slskd_search_results filters by extension, bit rate and peer, and pages', async () => {
    slskd.responses = [
      { username: 'a', fileCount: 3, hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 1, files: [file('A\\one.flac', 1), file('B\\two.mp3', 2, { bitRate: 128 }), file('C\\three.mp3', 3, { bitRate: 320 })] },
      { username: 'b', fileCount: 1, hasFreeUploadSlot: true, queueLength: 1, uploadSpeed: 1, files: [file('D\\four.FLAC', 4), file('E\\locked.flac', 5, { isLocked: true })] },
    ];
    const { body: search } = await call('slskd_search', { query: 'x' });
    const flac = await call('slskd_search_results', { search_id: search.searchId, extensions: ['.FLAC'] });
    assert.deepEqual(flac.body.folders.map((f: any) => f.folder), ['A', 'D']);
    const loud = await call('slskd_search_results', { search_id: search.searchId, min_bitrate: 256 });
    assert.deepEqual(loud.body.folders.map((f: any) => f.folder), ['C']);
    const onlyB = await call('slskd_search_results', { search_id: search.searchId, username: 'b' });
    assert.deepEqual(onlyB.body.folders.map((f: any) => f.folder), ['D']);
    const second = await call('slskd_search_results', { search_id: search.searchId, max_folders: 1, offset: 1 });
    assert.equal(second.body.folders.length, 1);
    assert.equal(second.body.folderCount, 4);
    assert.equal(second.body.moreFolders, 2);
  });

  it('caps files per folder and the size of an answer', async () => {
    const many = Array.from({ length: 80 }, (_, i) => file(`Big\\Folder\\${String(i).padStart(3, '0')} ${'x'.repeat(200)}.flac`, i));
    slskd.responses = Array.from({ length: 40 }, (_, p) => ({ username: `peer${p}`, fileCount: 80, hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 1, files: many }));
    const { body } = await call('slskd_search', { query: 'big', max_folders: 50 });
    assert.equal(body.folders[0].files.length, MAX_FILES_PER_FOLDER);
    assert.equal(body.folders[0].moreFiles, 80 - MAX_FILES_PER_FOLDER);
    assert.ok(body.folders.length < 40, 'the size cap dropped no folder');
    assert.equal(body.moreFolders, 40 - body.folders.length);
    assert.ok(JSON.stringify(body).length < 80_000);
  });

  it('runs concurrent search starts and enqueues one at a time', async () => {
    slskd.responses = [];
    const searches = Array.from({ length: 3 }, (_, i) => call('slskd_search', { query: `q${i}`, wait_seconds: 0 }));
    const downloads = Array.from({ length: 3 }, (_, i) => call('slskd_download', { username: `u${i}`, files: [{ filename: `f${i}`, size: i }] }));
    const results = await Promise.all([...searches, ...downloads]);
    for (const r of results) assert.equal(r.isError, false, JSON.stringify(r.body));
    assert.equal(slskd.maxExclusive, 1);
    assert.equal(slskd.busy, 0, 'slskd answered 429');
    assert.equal(slskd.enqueued.length, 3);
  });

  it('slskd_browse_user lists folders, filters them, and lists one folder with full paths', async () => {
    const all = await call('slskd_browse_user', { username: 'some peer' });
    assert.deepEqual(all.body.folders, [
      { directory: 'Music\\Artist\\Album A', fileCount: 2 },
      { directory: 'Music\\Other\\Live', fileCount: 1 },
    ]);
    assert.equal(all.body.lockedFolderCount, 1);
    const live = await call('slskd_browse_user', { username: 'some peer', contains: 'LIVE' });
    assert.deepEqual(live.body.folders.map((f: any) => f.directory), ['Music\\Other\\Live']);
    const dir = await call('slskd_browse_user', { username: 'some peer', directory: 'Music\\Artist\\Album A', extensions: ['flac'] });
    assert.deepEqual(dir.body.files, [{ filename: 'Music\\Artist\\Album A\\01 One.flac', size: 30_000_000, extension: 'flac' }]);
    assert.ok(slskd.requests.includes('GET /api/v0/users/some%20peer/browse'), 'username not URL-encoded');
  });

  it('slskd_user_info gives presence and upload slots; an offline peer is a tool error', async () => {
    const { body } = await call('slskd_user_info', { username: 'peer' });
    assert.deepEqual(body, { username: 'peer', presence: 'Online', isPrivileged: false, description: "peer's profile", hasFreeUploadSlot: true, queueLength: 3, uploadSlots: 2 });
    const ghost = await call('slskd_user_info', { username: 'ghost' });
    assert.equal(ghost.isError, true);
    assert.match(ghost.body, /slskd answered 404 .*offline/);
  });

  it('slskd_downloads counts states and lists the chosen group', async () => {
    slskd.transfers = [
      { id: 't1', username: 'a', filename: 'A\\1.flac', size: 10, state: 'InProgress', percentComplete: 42.123, averageSpeed: 1000.4, requestedAt: '2026-12-24T10:00:00Z' },
      { id: 't2', username: 'a', filename: 'A\\2.flac', size: 11, state: 'Queued, Remotely', placeInQueue: 4, requestedAt: '2026-12-24T11:00:00Z' },
      { id: 't3', username: 'b', filename: 'B\\3.flac', size: 12, state: 'Completed, Errored', exception: 'Transfer rejected', requestedAt: '2026-12-24T09:00:00Z' },
      { id: 't4', username: 'b', filename: 'B\\4.flac', size: 13, state: 'Completed, Succeeded', requestedAt: '2026-12-24T08:00:00Z' },
    ];
    const active = await call('slskd_downloads');
    assert.deepEqual(active.body.counts, { InProgress: 1, 'Queued, Remotely': 1, 'Completed, Errored': 1, 'Completed, Succeeded': 1 });
    assert.deepEqual(active.body.downloads.map((d: any) => d.id), ['t2', 't1']);
    assert.equal(active.body.downloads[1].percentComplete, 42.1);
    const failed = await call('slskd_downloads', { state: 'failed' });
    assert.deepEqual(failed.body.downloads.map((d: any) => [d.id, d.error]), [['t3', 'Transfer rejected']]);
    const fromB = await call('slskd_downloads', { state: 'all', username: 'b' });
    assert.deepEqual(fromB.body.downloads.map((d: any) => d.id), ['t3', 't4']);
  });

  it('slskd_shares lists what the NAS shares', async () => {
    const { body } = await call('slskd_shares');
    assert.deepEqual(body, { shares: [{ host: 'local', alias: 'music', remotePath: '@@abc\\music', excluded: false, directories: 12, files: 340 }] });
  });

  it('slskd_download queues files from one peer', async () => {
    const { body } = await call('slskd_download', { username: 'peer with space', files: [{ filename: 'A\\1.flac', size: 10 }, { filename: 'A\\2.flac', size: 11 }] });
    assert.equal(body.requested, 2);
    assert.equal(body.enqueued.length, 2);
    assert.deepEqual(slskd.enqueued, [{ username: 'peer with space', files: [{ filename: 'A\\1.flac', size: 10 }, { filename: 'A\\2.flac', size: 11 }] }]);
  });

  it('slskd_cancel_download cancels, optionally removing it', async () => {
    slskd.transfers = [{ id: 'c1', username: 'a', filename: 'A\\1.flac', size: 10, state: 'InProgress' }];
    const { body } = await call('slskd_cancel_download', { username: 'a', id: 'c1', remove: true });
    assert.deepEqual(body, { cancelled: true, username: 'a', id: 'c1', removed: true });
    assert.ok(slskd.requests.includes('DELETE /api/v0/transfers/downloads/a/c1?remove=true'));
    assert.equal(slskd.transfers[0]!.state, 'Completed, Cancelled');
  });

  it('slskd_retry_download re-queues the same file and size, and refuses one that did not fail', async () => {
    slskd.transfers = [
      { id: 'r1', username: 'a b', filename: 'A\\1.flac', size: 10, state: 'Completed, TimedOut' },
      { id: 'r2', username: 'a b', filename: 'A\\2.flac', size: 11, state: 'Completed, Succeeded' },
    ];
    const { body } = await call('slskd_retry_download', { username: 'a b', id: 'r1' });
    assert.equal(body.retried, 'A\\1.flac');
    assert.equal(body.previousState, 'Completed, TimedOut');
    assert.deepEqual(slskd.enqueued, [{ username: 'a b', files: [{ filename: 'A\\1.flac', size: 10 }] }]);
    const refused = await call('slskd_retry_download', { username: 'a b', id: 'r2' });
    assert.equal(refused.isError, true);
    assert.match(refused.body, /only a failed download can be retried/);
    assert.equal(slskd.enqueued.length, 1);
  });

  it('refuses /mcp without a known client token', async () => {
    const cases: Record<string, string | undefined> = {
      'no header': undefined,
      'Basic scheme': `Basic ${Buffer.from(`x:${TOKEN}`).toString('base64')}`,
      'unknown token': 'Bearer test-token-nobody-000000000000000000000',
      'known token plus a character': `Bearer ${TOKEN}x`,
    };
    for (const [name, authorization] of Object.entries(cases)) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(authorization === undefined ? {} : { authorization }) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      assert.equal(res.status, 401, name);
      assert.equal(res.headers.get('www-authenticate'), 'Bearer realm="slskd-gateway"', name);
      assert.equal(await res.text(), 'unauthorized\n', name);
    }
  });
});
