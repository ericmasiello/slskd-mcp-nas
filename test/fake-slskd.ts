// A fake slskd: just the routes the tools call, in memory, on a local port.
// Like the real one it wants the X-API-Key header and answers 429 to a second
// search start or enqueue while one is still going, so the tests can see that
// the gateway never overlaps them.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SearchResponse, Transfer } from '../src/slskd.ts';

export const API_KEY = 'test-slskd-api-key-000000000000';

export interface FakeSlskd {
  server: Server;
  url: string;
  /** Every request as "METHOD /path?query", in order. */
  requests: string[];
  /** Bodies of the enqueue calls, per username. */
  enqueued: { username: string; files: { filename: string; size: number }[] }[];
  /** The most search starts or enqueues slskd saw running at once. */
  maxExclusive: number;
  /** How many requests got 429. */
  busy: number;
  /** Search responses every new search gets. */
  responses: SearchResponse[];
  /** How many GET /searches/{id} calls a search takes to complete. */
  pollsToComplete: number;
  transfers: Transfer[];
  close(): Promise<void>;
}

const START_DELAY_MS = 60;

function json(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<any> {
  let text = '';
  for await (const chunk of req) text += chunk;
  return text === '' ? undefined : JSON.parse(text);
}

export async function startFakeSlskd(): Promise<FakeSlskd> {
  const searches = new Map<string, { id: string; searchText: string; polls: number }>();
  let exclusive = 0;

  const fake: FakeSlskd = {
    server: undefined as unknown as Server,
    url: '',
    requests: [],
    enqueued: [],
    maxExclusive: 0,
    busy: 0,
    responses: [],
    pollsToComplete: 2,
    transfers: [],
    close: () => new Promise((resolve) => fake.server.close(() => resolve())),
  };

  /** Runs `work` as one of slskd's one-at-a-time operations. */
  async function oneAtATime(res: ServerResponse, work: () => Promise<void>): Promise<void> {
    if (exclusive > 0) {
      fake.busy += 1;
      res.writeHead(429).end('Only one concurrent operation is permitted.');
      return;
    }
    exclusive += 1;
    fake.maxExclusive = Math.max(fake.maxExclusive, exclusive);
    try {
      await new Promise((resolve) => setTimeout(resolve, START_DELAY_MS));
      await work();
    } finally {
      exclusive -= 1;
    }
  }

  function searchView(s: { id: string; searchText: string; polls: number }) {
    const done = s.polls >= fake.pollsToComplete;
    return {
      id: s.id,
      searchText: s.searchText,
      state: done ? 'Completed, TimedOut' : 'InProgress',
      isComplete: done,
      responseCount: done ? fake.responses.length : 0,
      fileCount: done ? fake.responses.reduce((n, r) => n + r.files.length, 0) : 0,
    };
  }

  fake.server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://slskd');
    fake.requests.push(`${req.method} ${url.pathname}${url.search}`);
    if (req.headers['x-api-key'] !== API_KEY) return json(res, 401);
    const path = url.pathname.replace(/^\/api\/v0/, '');
    const parts = path.split('/').slice(1).map(decodeURIComponent);
    const route = `${req.method} ${path}`;

    if (route === 'GET /server') {
      return json(res, 200, { address: 'vps.slsknet.org:2271', state: 'Connected, LoggedIn', username: 'fake-user', isConnected: true, isLoggedIn: true, isTransitioning: false });
    }
    if (route === 'GET /application/version') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('0.26.2.65534+8ae1a1af');
      return;
    }
    if (route === 'POST /searches') {
      const body = await readBody(req);
      return oneAtATime(res, async () => {
        const s = { id: body.id, searchText: body.searchText, polls: 0 };
        searches.set(s.id, s);
        json(res, 200, searchView(s));
      });
    }
    if (req.method === 'GET' && parts[0] === 'searches' && parts.length >= 2) {
      const s = searches.get(parts[1]!);
      if (!s) return json(res, 404);
      if (parts[2] === 'responses') return json(res, 200, s.polls >= fake.pollsToComplete ? fake.responses : []);
      s.polls += 1;
      return json(res, 200, searchView(s));
    }
    if (parts[0] === 'users' && parts.length >= 3) {
      const user = parts[1]!;
      if (user === 'ghost') return json(res, 404, 'User ghost appears to be offline');
      if (route.startsWith('GET') && parts[2] === 'browse') {
        return json(res, 200, {
          directoryCount: 2,
          directories: [
            { name: 'Music\\Artist\\Album A', fileCount: 2, files: [{ filename: '01 One.flac', size: 30_000_000, extension: 'flac' }, { filename: '02 Two.flac', size: 31_000_000 }] },
            { name: 'Music\\Other\\Live', fileCount: 1, files: [{ filename: 'live.mp3', size: 9_000_000, bitRate: 320 }] },
          ],
          lockedDirectoryCount: 1,
          lockedDirectories: [{ name: 'Music\\Private', fileCount: 3 }],
        });
      }
      if (req.method === 'POST' && parts[2] === 'directory') {
        const { directory } = await readBody(req);
        return json(res, 200, [{ name: directory, fileCount: 2, files: [{ filename: '01 One.flac', size: 30_000_000 }, { filename: 'cover.jpg', size: 100_000 }] }]);
      }
      if (req.method === 'GET' && parts[2] === 'info') {
        return json(res, 200, { description: `${user}'s profile`, hasFreeUploadSlot: true, queueLength: 3, uploadSlots: 2 });
      }
      if (req.method === 'GET' && parts[2] === 'status') return json(res, 200, { presence: 'Online', isPrivileged: false });
    }
    if (route === 'GET /transfers/downloads') {
      const byUser = new Map<string, Transfer[]>();
      for (const t of fake.transfers) byUser.set(t.username, [...(byUser.get(t.username) ?? []), t]);
      return json(res, 200, [...byUser].map(([username, files]) => ({ username, directories: [{ directory: 'x', fileCount: files.length, files }] })));
    }
    if (parts[0] === 'transfers' && parts[1] === 'downloads' && parts.length === 3 && req.method === 'POST') {
      const files = await readBody(req);
      return oneAtATime(res, async () => {
        fake.enqueued.push({ username: parts[2]!, files });
        json(res, 201, { enqueued: files.map((f: { filename: string }) => ({ filename: f.filename, state: 'Queued, Locally' })), failed: [] });
      });
    }
    if (parts[0] === 'transfers' && parts[1] === 'downloads' && parts.length === 4) {
      const t = fake.transfers.find((x) => x.username === parts[2] && x.id === parts[3]);
      if (!t) return json(res, 404);
      if (req.method === 'GET') return json(res, 200, t);
      if (req.method === 'DELETE') {
        t.state = 'Completed, Cancelled';
        return json(res, 204);
      }
    }
    if (route === 'GET /shares') {
      return json(res, 200, { local: [{ id: 'abc', alias: 'music', isExcluded: false, localPath: '/music', remotePath: '@@abc\\music', directories: 12, files: 340 }] });
    }
    json(res, 404, `no route ${route}`);
  });

  await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  return fake;
}
