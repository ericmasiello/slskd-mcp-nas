// slskd's REST API, as far as the tools need it (ADR 0001): fetch with an
// X-API-Key header, every route under /api/v0. The key has role readwrite, so
// options, restart, shutdown and file deletion stay out of reach whatever the
// gateway asks.
//
// slskd allows one search start and one enqueue at a time across all callers
// and answers 429 to the next. The gateway runs them one after another, so its
// own MCP sessions never collide, and retries a 429 a few times for the web UI.

export class SlskdError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'SlskdError';
    this.status = status;
  }
}

export interface SlskdOptions {
  /** slskd's base URL, such as http://slskd:5030. */
  url: string;
  apiKey: string;
  /** Per-request timeout; browsing a large share takes longer. */
  timeoutMs?: number;
  /** How long to wait before retrying a 429; tests shorten it. */
  busyRetryMs?: number;
}

export interface ServerState {
  address?: string;
  state: string;
  username?: string;
  isConnected: boolean;
  isLoggedIn: boolean;
  isTransitioning?: boolean;
}

export interface SearchFile {
  filename: string;
  size: number;
  extension?: string;
  bitRate?: number;
  bitDepth?: number;
  sampleRate?: number;
  length?: number;
  isLocked?: boolean;
}

export interface SearchResponse {
  username: string;
  fileCount: number;
  files: SearchFile[];
  lockedFileCount?: number;
  hasFreeUploadSlot: boolean;
  queueLength: number;
  uploadSpeed: number;
}

export interface Search {
  id: string;
  searchText: string;
  state: string;
  isComplete: boolean;
  responseCount: number;
  fileCount: number;
  lockedFileCount?: number;
  startedAt?: string;
  endedAt?: string;
}

export interface SearchRequest {
  id: string;
  searchText: string;
  searchTimeout?: number;
  responseLimit?: number;
  fileLimit?: number;
}

export interface Directory {
  name: string;
  fileCount: number;
  files?: SearchFile[];
}

export interface BrowseResponse {
  directoryCount?: number;
  directories: Directory[];
  lockedDirectoryCount?: number;
  lockedDirectories?: Directory[];
}

export interface UserInfo {
  description?: string;
  hasFreeUploadSlot?: boolean;
  queueLength?: number;
  uploadSlots?: number;
}

export interface UserStatus {
  presence?: string;
  isPrivileged?: boolean;
}

export interface Transfer {
  id: string;
  username: string;
  direction?: string;
  filename: string;
  size: number;
  state: string;
  bytesTransferred?: number;
  averageSpeed?: number;
  percentComplete?: number;
  placeInQueue?: number | null;
  exception?: string | null;
  requestedAt?: string;
  endedAt?: string | null;
}

export interface TransferUser {
  username: string;
  directories: { directory: string; fileCount?: number; files: Transfer[] }[];
}

export interface EnqueueResult {
  enqueued: unknown[];
  failed: unknown[];
}

export interface Share {
  id: string;
  alias?: string;
  isExcluded?: boolean;
  localPath?: string;
  remotePath?: string;
  directories?: number | null;
  files?: number | null;
}

/** encodeURIComponent for path segments: Soulseek usernames may hold spaces. */
const seg = encodeURIComponent;

const BUSY_RETRIES = 4;

export class Slskd {
  readonly #url: string;
  readonly #apiKey: string;
  readonly #timeoutMs: number;
  readonly #busyRetryMs: number;
  /** The tail of the queue of search starts and enqueues. */
  #exclusive: Promise<unknown> = Promise.resolve();

  constructor(options: SlskdOptions) {
    this.#url = options.url.replace(/\/+$/, '');
    this.#apiKey = options.apiKey;
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.#busyRetryMs = options.busyRetryMs ?? 1_000;
  }

  /** Runs `work` after every earlier exclusive call has settled. */
  #oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#exclusive.then(work, work);
    this.#exclusive = run.catch(() => undefined);
    return run;
  }

  async #request<T>(method: string, path: string, body?: unknown, timeoutMs = this.#timeoutMs): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      let res: Response;
      try {
        res = await fetch(`${this.#url}/api/v0${path}`, {
          method,
          headers: {
            'x-api-key': this.#apiKey,
            accept: 'application/json',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const cause = error as Error;
        const why = cause.name === 'TimeoutError' ? `no answer within ${timeoutMs / 1000} s` : cause.message;
        throw new SlskdError(`slskd unreachable (${method} ${path}): ${why}`);
      }
      if (res.status === 429 && attempt < BUSY_RETRIES) {
        await res.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, this.#busyRetryMs * (attempt + 1)));
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        // slskd puts a short reason in the body (a string or problem JSON);
        // it never echoes the API key.
        const reason = text.trim().slice(0, 300) || res.statusText;
        throw new SlskdError(`slskd answered ${res.status} to ${method} ${path}: ${reason}`, res.status);
      }
      if (text === '') return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        return text as T;
      }
    }
  }

  server(): Promise<ServerState> {
    return this.#request('GET', '/server');
  }

  version(): Promise<string> {
    return this.#request('GET', '/application/version');
  }

  startSearch(request: SearchRequest): Promise<Search> {
    return this.#oneAtATime(() => this.#request('POST', '/searches', request));
  }

  search(id: string): Promise<Search> {
    return this.#request('GET', `/searches/${seg(id)}`);
  }

  searchResponses(id: string): Promise<SearchResponse[]> {
    return this.#request('GET', `/searches/${seg(id)}/responses`);
  }

  /** A peer's whole share; slskd answers once the browse finishes. */
  browse(username: string): Promise<BrowseResponse> {
    return this.#request('GET', `/users/${seg(username)}/browse`, undefined, this.#timeoutMs * 3);
  }

  directory(username: string, directory: string): Promise<Directory[]> {
    return this.#request('POST', `/users/${seg(username)}/directory`, { directory });
  }

  userInfo(username: string): Promise<UserInfo> {
    return this.#request('GET', `/users/${seg(username)}/info`);
  }

  userStatus(username: string): Promise<UserStatus> {
    return this.#request('GET', `/users/${seg(username)}/status`);
  }

  downloads(): Promise<TransferUser[]> {
    return this.#request('GET', '/transfers/downloads');
  }

  download(username: string, id: string): Promise<Transfer> {
    return this.#request('GET', `/transfers/downloads/${seg(username)}/${seg(id)}`);
  }

  /** Queues files from one peer. slskd marks this route obsolete in favour of
   * batches, but 0.26.2 serves both, and it is what the web UI calls. */
  enqueue(username: string, files: { filename: string; size: number }[]): Promise<EnqueueResult> {
    return this.#oneAtATime(() => this.#request('POST', `/transfers/downloads/${seg(username)}`, files));
  }

  cancelDownload(username: string, id: string, remove: boolean): Promise<void> {
    return this.#request('DELETE', `/transfers/downloads/${seg(username)}/${seg(id)}?remove=${remove}`);
  }

  shares(): Promise<Record<string, Share[]>> {
    return this.#request('GET', '/shares');
  }
}
