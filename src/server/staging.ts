// @WHAT: One staging folder — complete files, half-received chunked files, resume bookkeeping, content-hash check
// @PART:  server
// @ENTRY: Staging, UploadError
//
// @BEHAVIOR: Files are named by id (`f-<id>`). A chunked file lives as `f-<id>.part` (preallocated to its total size)
//            plus `f-<id>.ranges` (JSON: total + merged received ranges). Chunks may arrive in any order, in
//            parallel and more than once: every write goes to its own offset and only the byte ranges that were
//            fully received are recorded, so a dropped connection never leaves a record that is not true.
//            The record is persisted after every chunk, so a server restart in the middle of an upload resumes.

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, link, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { addRange, CONTENT_ID_RE, ERR, isComplete, sumRanges, type BeginReply, type ChunkReply, type Range } from '../protocol';

export class UploadError extends Error {
  constructor(readonly status: number, readonly code: string, readonly extra: Record<string, unknown> = {}) {
    super(code);
  }
}

interface RangesFile {
  total: number;
  ranges: Range[];
}

const fileName = (id: string) => `f-${id}`;
const COMPLETE_RE = /^f-([a-z0-9]{1,16})$/;
const RANGES_RE = /^f-([a-z0-9]{1,16})\.ranges$/;

/** Serialises async work per key (the range bookkeeping of one file) without blocking other files. */
class KeyedMutex {
  private tails = new Map<string, Promise<unknown>>();
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.tails.set(key, next.catch(() => undefined));
    return next;
  }
}

export async function contentIdOf(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest().subarray(0, 8).toString('hex');
}

export interface StagingOptions {
  /** Check a finished chunked file against its id when the id looks like a content hash (16 hex). Default true. */
  verifyContentId?: boolean;
  maxChunkBytes: number;
}

/** Shared by every Staging instance: the router makes one per request, but a file's bookkeeping must be serialised across requests. */
const mutex = new KeyedMutex();

export class Staging {

  constructor(readonly dir: string, private opts: StagingOptions) {}

  /** Creates the folder and answers what is already there. */
  async begin(): Promise<BeginReply> {
    await mkdir(this.dir, { recursive: true });
    return this.scan();
  }

  async scan(): Promise<BeginReply> {
    const reply: BeginReply = { have: {}, partial: {}, partialTotal: {} };
    for (const name of await readdir(this.dir)) {
      const complete = COMPLETE_RE.exec(name)?.[1];
      if (complete) {
        reply.have[complete] = (await stat(join(this.dir, name))).size;
        continue;
      }
      const partial = RANGES_RE.exec(name)?.[1];
      if (!partial) continue;
      const meta = await this.readRanges(partial);
      if (meta) {
        reply.partial[partial] = meta.ranges;
        reply.partialTotal[partial] = meta.total;
      }
    }
    return reply;
  }

  /** Files of an earlier version (hard link, copy as fallback): a re-upload only sends what changed. */
  async reuseFrom(liveDir: string): Promise<void> {
    const names = await readdir(liveDir).catch(() => [] as string[]);
    const present = new Set(await readdir(this.dir));
    for (const name of names) {
      if (!COMPLETE_RE.test(name) || present.has(name)) continue;
      await link(join(liveDir, name), join(this.dir, name)).catch(() => copyFile(join(liveDir, name), join(this.dir, name)));
    }
  }

  /** A small file in one request. Written under a temp name so a half-received file never has its final name. */
  async putWhole(id: string, body: Readable, maxBytes = Infinity): Promise<number> {
    const tmp = join(this.dir, `${fileName(id)}.tmp`);
    let seen = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        seen += chunk.length;
        cb(seen > maxBytes ? new UploadError(413, ERR.tooLarge) : null, chunk);
      },
    });
    try {
      await pipeline(body, cap, createWriteStream(tmp));
      if (seen === 0) throw new UploadError(400, ERR.fileRequired);
      await rm(join(this.dir, `${fileName(id)}.ranges`), { force: true });
      await rename(tmp, join(this.dir, fileName(id)));
      return seen;
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }

  /**
   * One chunk of a big file at `offset`. Idempotent and order-free. Returns the bytes received so far and whether
   * the file is now complete (then it has been verified and renamed to its final name).
   */
  async putRange(id: string, offset: number, total: number, body: Readable, onActivity: () => void): Promise<ChunkReply> {
    const part = join(this.dir, `${fileName(id)}.part`);
    if (await stat(join(this.dir, fileName(id))).then(() => true, () => false)) {
      // A duplicate of a chunk that arrived after the file was completed: nothing to do, but the body must be consumed.
      await pipeline(body, new Writable({ write: (_c, _e, cb) => cb() }));
      return { received: total, done: true };
    }
    await mutex.run(join(this.dir, id), async () => {
      const meta = await this.readRanges(id);
      if (meta && meta.total !== total) throw new UploadError(409, ERR.totalMismatch, { total: meta.total });
      if (!meta) {
        await rm(part, { force: true });
        const fh = await open(part, 'w');
        await fh.truncate(total);
        await fh.close();
        await this.writeRanges(id, { total, ranges: [] });
      }
    });

    let seen = 0;
    const room = total - offset;
    const { maxChunkBytes } = this.opts;
    const cap = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        seen += chunk.length;
        onActivity();
        cb(seen > maxChunkBytes || seen > room ? new UploadError(400, ERR.chunkInvalid) : null, chunk);
      },
    });
    await pipeline(body, cap, createWriteStream(part, { flags: 'r+', start: offset }));

    return mutex.run(join(this.dir, id), async () => {
      const meta = await this.readRanges(id);
      if (!meta) return { received: total, done: true }; // finished by a concurrent duplicate chunk
      meta.ranges = addRange(meta.ranges, offset, offset + seen);
      if (!isComplete(meta.ranges, total)) {
        await this.writeRanges(id, meta);
        return { received: sumRanges(meta.ranges), done: false };
      }
      if (this.opts.verifyContentId !== false && CONTENT_ID_RE.test(id) && (await contentIdOf(part)) !== id) {
        await rm(part, { force: true });
        await rm(join(this.dir, `${fileName(id)}.ranges`), { force: true });
        throw new UploadError(422, ERR.hashMismatch);
      }
      await rename(part, join(this.dir, fileName(id)));
      await rm(join(this.dir, `${fileName(id)}.ranges`), { force: true });
      return { received: total, done: true };
    });
  }

  /** Drops everything that is not a complete file listed in `keep` (and not in `keepNames`, e.g. the commit file). */
  async prune(keep: Set<string>, keepNames: Set<string> = new Set()): Promise<void> {
    for (const name of await readdir(this.dir)) {
      if (keepNames.has(name)) continue;
      const id = COMPLETE_RE.exec(name)?.[1];
      if (id && keep.has(id)) continue;
      await rm(join(this.dir, name), { recursive: true, force: true });
    }
  }

  private async readRanges(id: string): Promise<RangesFile | null> {
    try {
      return JSON.parse(await readFile(join(this.dir, `${fileName(id)}.ranges`), 'utf8')) as RangesFile;
    } catch {
      return null;
    }
  }

  private async writeRanges(id: string, meta: RangesFile): Promise<void> {
    const path = join(this.dir, `${fileName(id)}.ranges`);
    await writeFile(`${path}.tmp`, JSON.stringify(meta));
    await rename(`${path}.tmp`, path);
  }
}
