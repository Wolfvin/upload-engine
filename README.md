# upload-engine

A resumable, de-duplicating, parallel file-upload engine that plugs into any app. Born in
[Panggung Slide](https://github.com/Wolfvin/Coretax-Auto-Downloader) (a 105 MB presentation uploaded over a slow link
that kept dropping), extracted here so it can be experimented on in isolation and then dropped into anything.

> Status: **experimental, unpublished** (`"private": true`). The protocol and the server core are tested; tuning
> is ongoing — see [docs/EXPERIMENTS.md](docs/EXPERIMENTS.md) for what has actually been measured.

## What it does

- **Skips what the server already has.** Files are content-addressed. `begin` answers which files are complete and which
  byte ranges of big files already arrived; the client sends only the rest. Re-uploading a deck that changed one slide
  sends one slide.
- **Resumes.** A dropped connection, a cancel, a closed tab, even a server restart in the middle: call it again with the
  same files and it continues. Received ranges are persisted per chunk.
- **Sends big files as chunks, in any order, in parallel, more than once.** Every chunk is written at its own offset; a
  duplicate is harmless. Finished files are verified against their content hash.
- **Chooses how many connections to use** (`concurrency: 'adaptive'`) from measured throughput: slow start, then
  alternating probes down and up. One connection often cannot fill a path; past the knee more connections only cost.
- **Atomic swap.** A new version is assembled in a staging folder and replaces the live one in two renames, after your
  validation hook accepts it. A failed upload leaves the old version serving.
- **Retries** network errors and 5xx with backoff; never retries a 4xx.
- **Stall watchdog.** A request that makes no progress for `stallMs` (default 8 s) is aborted and retried at once on a fresh connection
  (on the real path a request would sit at 0 bytes for 15+ s while the next one ran at full speed).
- **`resilientRequest`**: the same watchdog + retry for an *ordinary single request* (a form post, one photo) without the package protocol.
  It will not retry a POST whose body was fully sent (that could create the thing twice) unless you say `idempotent: true`.

## Shape

```
upload-engine            protocol: types, defaults, byte-range arithmetic (pure)
upload-engine/server     Staging (the folder logic) + createUploadRouter (Express adapter)
upload-engine/client     uploadPackage, resilientRequest, AdaptiveController, browser transports (XHR with progress, fetch)
upload-engine/client/node  Node transport (node:http with backpressure-paced progress)
```

The engine knows nothing about *what* is uploaded. The host says **where** (`resolve`: auth + folders) and **what makes a
finished upload valid** (`commit.validate`). See [docs/INTEGRATION.md](docs/INTEGRATION.md) and
[docs/PROTOCOL.md](docs/PROTOCOL.md).

```ts
// server (Express)
import { createUploadRouter, UploadError } from 'upload-engine/server';
const engine = createUploadRouter({
  resolve: async (req) => ({ key: userId(req), liveDir: '/data/u1/live', stagingDir: '/data/u1/next' }),
  commit: {
    fileName: 'model.json',
    maxBytes: 32 * 1024 * 1024,
    validate: async ({ commitPath }) => ({ keep: idsReferencedBy(await readJson(commitPath)), result: { ok: true } }),
  },
});
app.use('/api/deck', engine.router); // before any body parser

// client (browser)
import { uploadPackage, contentId } from 'upload-engine/client';
await uploadPackage({
  endpoint: '/api/deck',
  files: [{ id: await contentId(blob), blob }],
  commit: { body: JSON.stringify(model) },
  headers: () => ({ Authorization: `Bearer ${token()}` }),
  onProgress: (p) => console.log(p.done / p.total, p.connections, p.bytesPerSec),
});
```

## Develop

```bash
npm install
npm test          # server protocol + client end-to-end + adaptive controller
npm run typecheck
npm run bench     # shaped-link experiment, ~2 min (see docs/EXPERIMENTS.md)
npm run build     # dual ESM/CJS + types into dist/
```

## Principles for experiments

1. Every claim in the docs is a measurement, labelled with how it was taken (simulation vs real link).
2. A new strategy ships behind a switch (`concurrency`, options) and is compared in `experiments/` before it becomes
   a default.
3. The wire protocol changes only with a version note in `docs/PROTOCOL.md`; hosts in production must not break.
