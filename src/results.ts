// Shapes slskd's raw search responses and browses into answers small enough
// for a model: files grouped per peer folder, folders ranked by how soon the
// peer is likely to send, and everything capped by count and by size.
import type { Directory, SearchFile, SearchResponse } from './slskd.ts';

/** The most JSON text one tool answer carries; folders past it are dropped. */
export const MAX_ANSWER_CHARS = 60_000;
export const MAX_FILES_PER_FOLDER = 30;

export interface FileEntry {
  /** The full path the peer shares it under: what slskd_download takes. */
  filename: string;
  size: number;
  extension?: string;
  bitRate?: number;
  bitDepth?: number;
  sampleRate?: number;
  /** Seconds. */
  length?: number;
}

export interface Folder {
  username: string;
  folder: string;
  fileCount: number;
  totalSize: number;
  hasFreeUploadSlot: boolean;
  queueLength: number;
  /** Bytes per second, as the peer reports it. */
  uploadSpeed: number;
  files: FileEntry[];
  /** Files left out of `files` by the per-folder cap. */
  moreFiles?: number;
}

export interface Filter {
  /** Lower-case extensions without the dot, such as flac or mp3. */
  extensions?: string[] | undefined;
  minBitRate?: number | undefined;
  username?: string | undefined;
}

/** Soulseek paths use the peer's separator, almost always a backslash. */
export function splitPath(filename: string): { folder: string; name: string } {
  const at = Math.max(filename.lastIndexOf('\\'), filename.lastIndexOf('/'));
  return at === -1 ? { folder: '', name: filename } : { folder: filename.slice(0, at), name: filename.slice(at + 1) };
}

export function extensionOf(file: Pick<SearchFile, 'filename' | 'extension'>): string {
  const ext = file.extension || splitPath(file.filename).name.split('.').pop() || '';
  return ext.replace(/^\./, '').toLowerCase();
}

function entry(file: SearchFile, filename = file.filename): FileEntry {
  const out: FileEntry = { filename, size: file.size };
  const ext = extensionOf(file);
  if (ext) out.extension = ext;
  if (file.bitRate) out.bitRate = file.bitRate;
  if (file.bitDepth) out.bitDepth = file.bitDepth;
  if (file.sampleRate) out.sampleRate = file.sampleRate;
  if (file.length) out.length = file.length;
  return out;
}

function keep(file: SearchFile, filter: Filter): boolean {
  if (file.isLocked) return false;
  if (filter.extensions?.length && !filter.extensions.includes(extensionOf(file))) return false;
  if (filter.minBitRate !== undefined && (file.bitRate ?? 0) < filter.minBitRate) return false;
  return true;
}

/** Free slot first, then the shortest queue, then the fastest peer, then the
 * folder with the most matching files. */
function rank(a: Folder, b: Folder): number {
  return (
    Number(b.hasFreeUploadSlot) - Number(a.hasFreeUploadSlot) ||
    a.queueLength - b.queueLength ||
    b.uploadSpeed - a.uploadSpeed ||
    b.fileCount - a.fileCount ||
    a.username.localeCompare(b.username) ||
    a.folder.localeCompare(b.folder)
  );
}

/** Every matching file of every response, one Folder per peer folder, ranked. */
export function groupResponses(responses: SearchResponse[], filter: Filter = {}): Folder[] {
  const folders = new Map<string, Folder & { all: FileEntry[] }>();
  for (const response of responses) {
    if (filter.username !== undefined && response.username !== filter.username) continue;
    for (const file of response.files ?? []) {
      if (!keep(file, filter)) continue;
      const { folder } = splitPath(file.filename);
      const key = `${response.username}\u0000${folder}`;
      let group = folders.get(key);
      if (!group) {
        group = {
          username: response.username,
          folder,
          fileCount: 0,
          totalSize: 0,
          hasFreeUploadSlot: response.hasFreeUploadSlot,
          queueLength: response.queueLength,
          uploadSpeed: response.uploadSpeed,
          files: [],
          all: [],
        };
        folders.set(key, group);
      }
      group.all.push(entry(file));
      group.fileCount += 1;
      group.totalSize += file.size;
    }
  }
  return [...folders.values()]
    .map(({ all, ...folder }) => withFiles(folder, all))
    .sort(rank);
}

function withFiles(folder: Folder, all: FileEntry[]): Folder {
  all.sort((a, b) => a.filename.localeCompare(b.filename));
  const files = all.slice(0, MAX_FILES_PER_FOLDER);
  return { ...folder, files, ...(all.length > files.length ? { moreFiles: all.length - files.length } : {}) };
}

/** One browsed folder's files, with full paths ready for slskd_download. */
export function directoryFiles(directory: Directory, filter: Filter = {}): FileEntry[] {
  const sep = directory.name.includes('\\') || !directory.name.includes('/') ? '\\' : '/';
  return (directory.files ?? [])
    .filter((file) => keep(file, filter))
    .map((file) => {
      // Browse results name files relative to their folder; search results don't.
      const full = file.filename.startsWith(directory.name) ? file.filename : `${directory.name}${sep}${file.filename}`;
      return entry(file, full);
    })
    .sort((a, b) => a.filename.localeCompare(b.filename));
}

/**
 * Takes items from `offset` until `limit` or until the answer would pass
 * MAX_ANSWER_CHARS, and says how many it left out.
 */
export function page<T>(items: T[], offset: number, limit: number): { items: T[]; total: number; offset: number; more: number } {
  const out: T[] = [];
  let chars = 0;
  for (const item of items.slice(offset, offset + limit)) {
    const size = JSON.stringify(item).length;
    if (out.length > 0 && chars + size > MAX_ANSWER_CHARS) break;
    out.push(item);
    chars += size;
  }
  return { items: out, total: items.length, offset, more: Math.max(0, items.length - offset - out.length) };
}
