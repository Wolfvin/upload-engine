// @WHAT: Express adapter — the five endpoints of the upload protocol, wired to Staging + a per-target lock
// @PART:  server
// @ENTRY: createUploadRouter, UploadHttpError(=UploadError)
//
// @FLOW:    UPLOAD_PROTOCOL
// @CALLS:   host `resolve()` (auth + which folders), host `commit.validate()` (domain checks), Staging
// @MUTATES: <stagingDir>/*, <liveDir> (swapped at commit)
// @BEHAVIOR: The engine knows nothing about what is uploaded. The host says where (`resolve`) and what makes a
//            finished upload valid (`commit.validate`); the engine does transport: lock, staging, chunks, resume,
//            reuse of the live version's files, pruning, and the atomic swap staging → live.
//            Mount it before any body parser: bodies are consumed as raw streams.

import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { DEFAULTS, ERR, FILE_ID_RE } from '../protocol';
import { Staging, UploadError } from './staging';

export { UploadError };

export interface UploadTarget {
  /** Lock key — one upload per key at a time (e.g. a session id). */
  key: string;
  /** The version currently served (its files are reused). May not exist yet. */
  liveDir: string;
  /** Where the next version is assembled. */
  stagingDir: string;
}

export interface CommitContext {
  req: Request;
  target: UploadTarget;
  stagingDir: string;
  /** Path of the received commit body inside the staging folder. */
  commitPath: string;
}

export interface CommitDecision<R> {
  /** File ids that belong to the new version; every other staged file is dropped. */
  keep: Set<string>;
  /** Sent back to the client as-is (merged into `{ ok: true, … }`). */
  result: R;
}

export interface UploadRouterOptions<R = Record<string, unknown>> {
  /** Authorise the caller and say where this upload goes. Throw `UploadError(404|401|403, …)` to refuse. */
  resolve(req: Request): Promise<UploadTarget>;
  commit: {
    /** Name of the commit body inside staging (e.g. `model.json`). Always kept. */
    fileName: string;
    maxBytes: number;
    /** Domain validation. Throw `UploadError` to refuse; the previous version stays live. Files you create in the staging dir are kept only if listed in `keepNames`. */
    validate(ctx: CommitContext): Promise<CommitDecision<R>>;
    /** Extra names in staging to keep besides the commit file and kept ids (e.g. a manifest written by `validate`). */
    keepNames?: string[];
    /** Runs after the swap (store update, notify clients). */
    afterSwap?(ctx: CommitContext, result: R): Promise<void>;
  };
  lockIdleMs?: number;
  staleStagingMs?: number;
  maxChunkBytes?: number;
  maxWholeFileBytes?: number;
  verifyContentId?: boolean;
  /** Called with errors that are not `UploadError` (default: console.error). Those answer 500 `internal_error`. */
  onError?(e: unknown, req: Request): void;
}

export interface UploadEngine {
  router: Router;
  /** True while an upload for this key holds the lock (use it to show an "uploading" mark). */
  isUploading(key: string): boolean;
  /** Forget a key's lock (e.g. when its target is deleted). */
  forget(key: string): void;
}

export function createUploadRouter<R extends Record<string, unknown> = Record<string, unknown>>(opts: UploadRouterOptions<R>): UploadEngine {
  const lockIdleMs = opts.lockIdleMs ?? DEFAULTS.lockIdleMs;
  const staleMs = opts.staleStagingMs ?? DEFAULTS.staleStagingMs;
  const maxChunk = opts.maxChunkBytes ?? DEFAULTS.maxChunkBytes;
  const locks = new Map<string, number>();
  const isUploading = (key: string) => {
    const last = locks.get(key);
    return last !== undefined && Date.now() - last < lockIdleMs;
  };
  const touch = (key: string) => locks.set(key, Date.now());
  const staging = (t: UploadTarget) => new Staging(t.stagingDir, { maxChunkBytes: maxChunk, verifyContentId: opts.verifyContentId });

  const wrap = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler => (req: Request, res: Response, _next: NextFunction) => {
    fn(req, res).catch((e: unknown) => {
      if (res.headersSent) return;
      if (e instanceof UploadError) {
        res.status(e.status).json({ ...e.extra, ok: false, error: e.code });
        return;
      }
      (opts.onError ?? ((err) => console.error('[upload-engine]', err)))(e, req);
      res.status(500).json({ ok: false, error: 'internal_error' });
    });
  };

  const locked = async (req: Request): Promise<{ target: UploadTarget; st: Staging }> => {
    const target = await opts.resolve(req);
    if (!isUploading(target.key)) throw new UploadError(409, ERR.uploadNotStarted);
    touch(target.key);
    return { target, st: staging(target) };
  };
  const fileId = (req: Request): string => {
    const id = req.params.fileId;
    if (typeof id !== 'string' || !FILE_ID_RE.test(id)) throw new UploadError(400, ERR.fileIdInvalid);
    return id;
  };

  const router = Router({ mergeParams: true }); // so a host can mount it under a path with params (/sessions/:code/deck)

  router.post('/begin', wrap(async (req, res) => {
    const target = await opts.resolve(req);
    if (isUploading(target.key)) throw new UploadError(409, ERR.uploadInProgress);
    touch(target.key);
    const age = await stat(target.stagingDir).then((s) => Date.now() - s.mtimeMs).catch(() => 0);
    if (age > staleMs) await rm(target.stagingDir, { recursive: true, force: true });
    const st = staging(target);
    await mkdir(target.stagingDir, { recursive: true });
    await st.reuseFrom(target.liveDir);
    res.json({ ok: true, ...(await st.begin()) });
  }));

  // Frees the lock but keeps what arrived: choosing the same file again resumes.
  router.delete('/upload', wrap(async (req, res) => {
    const target = await opts.resolve(req);
    locks.delete(target.key);
    res.json({ ok: true });
  }));

  router.put('/files/:fileId', wrap(async (req, res) => {
    const { st } = await locked(req);
    const bytes = await st.putWhole(fileId(req), req, opts.maxWholeFileBytes);
    res.json({ ok: true, bytes });
  }));

  router.put('/files/:fileId/chunk', wrap(async (req, res) => {
    const { target, st } = await locked(req);
    const id = fileId(req);
    const offset = Number(req.query.offset);
    const total = Number(req.query.total);
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(total) || offset < 0 || total < 1 || offset >= total) throw new UploadError(400, ERR.chunkInvalid);
    const reply = await st.putRange(id, offset, total, req, () => touch(target.key));
    touch(target.key);
    res.json({ ok: true, ...reply });
  }));

  router.put('/', wrap(async (req, res) => {
    const { target, st } = await locked(req);
    const { commit } = opts;
    const commitPath = join(target.stagingDir, commit.fileName);
    const ctx: CommitContext = { req, target, stagingDir: target.stagingDir, commitPath };
    try {
      let seen = 0;
      const cap = new Transform({
        transform(chunk: Buffer, _e, cb) {
          seen += chunk.length;
          touch(target.key);
          cb(seen > commit.maxBytes ? new UploadError(413, ERR.tooLarge) : null, chunk);
        },
      });
      await pipeline(req, cap, createWriteStream(`${commitPath}.part`));
      if (seen === 0) throw new UploadError(400, ERR.fileRequired);
      await rename(`${commitPath}.part`, commitPath);

      const { keep, result } = await commit.validate(ctx);
      await st.prune(keep, new Set([commit.fileName, ...(commit.keepNames ?? [])]));

      const old = `${target.liveDir}.old`;
      await rm(old, { recursive: true, force: true });
      await rename(target.liveDir, old).catch(() => undefined); // no live version yet
      await rename(target.stagingDir, target.liveDir);
      await rm(old, { recursive: true, force: true });
      await commit.afterSwap?.(ctx, result);
      res.json({ ok: true, ...result });
    } catch (e) {
      await rm(`${commitPath}.part`, { force: true });
      throw e;
    } finally {
      locks.delete(target.key);
    }
  }));

  return { router, isUploading, forget: (key) => void locks.delete(key) };
}
