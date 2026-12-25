// scripts/drive-notify.sh against a temp project: which entries each run
// touches, by its stamp. Drive itself isn't involved; "touched" means the
// entry's mtime now equals the run's stamp.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'drive-notify.sh');
const OLD = new Date('2020-01-02T03:04:05Z');

function run(project: string): { status: number | null; out: string } {
  const r = spawnSync('bash', [SCRIPT], { env: { PATH: process.env.PATH, DRIVE_NOTIFY_PROJECT_DIR: project }, encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
}

const mtime = (path: string) => statSync(path, { bigint: true }).mtimeNs;

/** A project whose .env points at a downloads folder with a space in its name. */
function project(): { root: string; downloads: string; stamp: string } {
  const root = mkdtempSync(join(tmpdir(), 'drive-notify-'));
  const downloads = join(root, 'Drive', 'Soulseek Downloads');
  mkdirSync(downloads, { recursive: true });
  writeFileSync(join(root, '.env'), `SLSKD_UID=1026\nSLSKD_DOWNLOADS_DIR=${downloads}\n`);
  return { root, downloads, stamp: join(root, 'drive-notify', 'stamp') };
}

function put(path: string, when = OLD): void {
  writeFileSync(path, 'x');
  utimesSync(path, when, when);
}

/** Lets mtimes and ctimes move past the last stamp, even on coarse clocks. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 1_100));

test('first run touches everything; later runs only what changed since', async () => {
  const { root, downloads, stamp } = project();
  const album = join(downloads, "Artist - Album [2001] (FLAC) 'live'");
  mkdirSync(album);
  const track = join(album, '01 It\'s [a] $b *.flac');
  put(track);
  const loose = join(downloads, 'loose file.mp3');
  put(loose);
  utimesSync(album, OLD, OLD);

  let r = run(root);
  assert.deepEqual(r, { status: 0, out: '' });
  const first = mtime(stamp);
  for (const entry of [album, track, loose]) assert.equal(mtime(entry), first, entry);

  await tick();
  // A new download: a folder and a file written now.
  const fresh = join(downloads, 'New [x] (2026)');
  mkdirSync(fresh);
  const freshTrack = join(fresh, 'a b.flac');
  writeFileSync(freshTrack, 'x');
  // A download moved into an old folder keeping an old mtime: only its ctime is new.
  const moved = join(album, '02 Moved.flac');
  put(moved, new Date('2019-05-05T00:00:00Z'));

  r = run(root);
  assert.deepEqual(r, { status: 0, out: '' });
  const second = mtime(stamp);
  assert.ok(second > first);
  for (const entry of [fresh, freshTrack, moved, album]) assert.equal(mtime(entry), second, entry);
  for (const entry of [track, loose]) assert.equal(mtime(entry), first, `${entry} was touched again`);

  await tick();
  r = run(root);
  assert.deepEqual(r, { status: 0, out: '' });
  for (const entry of [fresh, freshTrack, moved, album]) assert.equal(mtime(entry), second, `${entry} was touched again`);
  for (const entry of [track, loose]) assert.equal(mtime(entry), first, `${entry} was touched again`);
  rmSync(root, { recursive: true, force: true });
});

test('reads a quoted downloads path', () => {
  const { root, downloads, stamp } = project();
  writeFileSync(join(root, '.env'), `SLSKD_DOWNLOADS_DIR="${downloads}"\n`);
  put(join(downloads, 'x y.flac'));
  assert.deepEqual(run(root), { status: 0, out: '' });
  assert.equal(mtime(join(downloads, 'x y.flac')), mtime(stamp));
  rmSync(root, { recursive: true, force: true });
});

test('fails with a message when the downloads path is missing or wrong', () => {
  const { root } = project();
  writeFileSync(join(root, '.env'), 'SLSKD_UID=1026\n');
  let r = run(root);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /drive-notify: SLSKD_DOWNLOADS_DIR is not set/);
  writeFileSync(join(root, '.env'), `SLSKD_DOWNLOADS_DIR=${join(root, 'nope')}\n`);
  r = run(root);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /drive-notify: downloads folder .*nope does not exist/);
  rmSync(join(root, '.env'));
  r = run(root);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /drive-notify: no .*\.env/);
  rmSync(root, { recursive: true, force: true });
});
