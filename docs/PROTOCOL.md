# Wire protocol (v1)

All endpoints live under a host-chosen prefix (`{base}`). Authentication is the host's business (`resolve`). Bodies of
`PUT` requests are raw bytes (files, chunks) or the commit body — **no body parser may sit in front of the router.**
Every answer is JSON: `{ ok: true, … }` or `{ ok: false, error: <code>, … }`.

## Lifecycle

```
POST   {base}/begin                          → { have, partial, partialTotal }   takes the lock
PUT    {base}/files/:id                       small file in one request            → { bytes }
PUT    {base}/files/:id/chunk?offset=&total=  one chunk of a big file              → { received, done }
PUT    {base}/                                commit body (host-defined)           → host result; swaps staging → live, releases the lock
DELETE {base}/upload                          release the lock, KEEP what arrived  → { ok }
```

- **Lock.** One upload per target `key` at a time. `begin` while locked → `409 upload_in_progress`. Any other call without a
  `begin` → `409 upload_not_started`. The lock is refreshed by every request start, every received chunk of data and every
  finished request, and expires after `lockIdleMs` (10 min) of silence.
- **Staging is kept** between attempts (up to `staleStagingMs`, 24 h). `begin` first hard-links every `f-*` file of the
  live version into staging, so the client never resends unchanged files.

## `begin` reply

| field | meaning |
|---|---|
| `have` | `{ id: bytes }` — files complete on the server (including those inherited from the live version) |
| `partial` | `{ id: [[start,end), …] }` — byte ranges of chunked files already received, merged and sorted |
| `partialTotal` | `{ id: total }` — the total those ranges were declared against (a mismatch means start over) |

The client skips `id` when `have[id]` equals its size, and for chunked files only sends `missingChunks(total, partial)`.

## Chunks

`PUT {base}/files/:id/chunk?offset=O&total=T`, body = bytes `[O, O+len)` of a file of `T` bytes.

- Order does not matter, chunks may overlap or repeat, several may be in flight. Each is written at its own offset in a
  preallocated `f-<id>.part`; a range is recorded **only after the whole chunk body arrived** (so a dropped connection
  leaves no false record). Records live in `f-<id>.ranges` and survive a server restart.
- When the recorded ranges cover `[0,T)` the file is verified (if `id` is 16 hex, the first 8 bytes of SHA-256 of the
  content must equal it) and renamed to `f-<id>`. A mismatch deletes the partial file and answers `422 hash_mismatch`.
- A repeated chunk after completion answers `{ done: true }`.

| error | status | meaning |
|---|---|---|
| `file_id_invalid` | 400 | id is not `[a-z0-9]{1,16}` |
| `chunk_invalid` | 400 | bad `offset`/`total`, chunk larger than `maxChunkBytes`, or past the end of the file |
| `total_mismatch` | 409 | the file was started with a different `total` (reply carries the recorded `total`) |
| `hash_mismatch` | 422 | finished bytes do not match the content id; the server discarded them |
| `file_required` | 400 | empty body |
| `too_large` | 413 | body above the host's limit |

## Commit

`PUT {base}/` with the commit body. The engine stores it as `<fileName>` inside staging, then calls the host's
`validate({ commitPath, … })`, which throws to refuse (the live version stays) or returns `{ keep, result }`. Staged files
not in `keep` are deleted, staging replaces live in two renames, `afterSwap` runs, the lock is released, and `result` is
merged into the reply.

## Client behaviour (not wire-visible, but part of the contract)

- Retry network errors, `408` and `5xx` with backoff 1 s → 8 s (5 tries); never retry other 4xx.
- On `hash_mismatch` send that file again from byte 0, once.
- On any final failure call `DELETE {base}/upload` so the lock is freed immediately; staging stays.

## Versioning

v1 is what is described here. Additive changes (new optional reply fields, new optional query parameters) keep v1.
Anything that changes the meaning of an existing field or endpoint becomes v2 and is served under a new prefix.
