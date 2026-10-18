# Experiments log

Every entry says **how** it was measured. Nothing here has been measured on a real internet path yet.

## 2026-10-18 — connection strategies on a shaped link (simulation)

**Setup.** `npm run bench`. Real server (Express + `Staging`) on localhost; a TCP proxy (`experiments/throttle-proxy.ts`)
in front shapes the client→server direction with a cap per connection and a cap shared by all connections. One 24 MB file
of random bytes per run (fresh each time, or the server would already have it), 2 MB chunks, Node transport, progress
windows of 1 s. Single run per cell; **run-to-run noise is large** (the same cell varied by up to ±40% between runs,
e.g. "8 connections" 3.6 s, 6.2 s on identical settings), so read the shape, not the decimals.

Scenario A — *per-connection limited*: 1.5 MB/s per connection, 12 MB/s for the path (one connection cannot fill it).
Scenario B — *uplink-bound*: 12 MB/s per connection but 3 MB/s for the whole path (nothing can beat 3 MB/s).

| strategy | A (s) run 1 | A run 2 | A run 3 | B (s) run 1 | B run 2 | B run 3 |
|---|---|---|---|---|---|---|
| 1 connection | 22.3 | 18.0 | 19.4 | 12.2 | 14.1 | 25.4 |
| 2 connections | 8.8 | 9.3 | 9.9 | 8.9 | 9.5 | 9.4 |
| 4 connections | 4.8 | 5.5 | 5.7 | 8.2 | 8.2 | 8.2 |
| 8 connections | 3.5 | 3.6 | 6.2 | 8.2 | 10.4 | 8.2 |
| adaptive | 5.7 *(v0: +1 steps, start 2)* | 4.4 *(slow start, start 2)* | 5.4 *(start 4)* | 10.4 | 12.8 | 8.5 |

**What it shows**

1. **One connection is slow even when the path is not the limit.** In B a single connection reached only 0.9–2 MB/s of
   a 3 MB/s path: between chunks it idles for the request/response round trip. Two connections already fill most of it.
   (This effect is probably *stronger* on a real path with real latency; unmeasured.)
2. **In A, parallelism scales almost linearly until the path cap** (1 → 2 → 4 → 8 connections: ~19 → 9.5 → 5.5 → 3.6 s).
3. **In B, more than 2–4 connections buys nothing**, and 8 was once worse than 4 (10.4 s) — consistent with extra
   connections adding contention, but one noisy run is not proof.
4. **Adaptive**: the first versions lost clearly on a short upload (ramp-up is paid in a 5–10 s transfer). Adding slow
   start (double while each step pays) and starting at 4 connections brought it within the noise of the best fixed
   setting in both scenarios (A 5.4 s vs 3.6–6.2; B 8.5 s vs 8.2). Its value is not beating a well-chosen fixed number on a
   *known* path but being safe on an *unknown* one: it found ~6–8 connections in A and stayed at 4 in B without being told.

**Not proven / next**

- Real paths (browser → CDN → origin) have latency, loss and shaping this proxy does not model. Next: a probe page
  that uploads random data to the real endpoint with 1/2/4/8 connections and prints the same table.
- Longer files (64–100 MB) to see how much of the adaptive cost is ramp-up (expected: it shrinks as the file grows).
- Window length (1 s) vs noise; whether a smoothed rate (EWMA) steadies the decisions.
- Chunk size: 2 MB here, 4 MB in Panggung. Bigger chunks = fewer round-trip gaps but coarser retry.

## 2026-10-18 — is the server (language) the limit? No: ceiling vs the real path

**Server ceiling** (`experiments/ceiling.ts`, localhost, no shaping, client and server in one Node process so this is a
*lower* bound): 256 MB in 3.97 s = **64 MB/s** with 1 connection, 3.33 s = **77 MB/s** with 4.

**Real path, measured from the owner's machine to the production VPS (fecttral.com → 72.62.126.87):**

- Connect 0.14 s, TLS 0.23 s, first byte 0.31 s (RTT ≈ 135 ms). Plain HTTP/1.1 on Apache; the domain resolves straight to
  the VPS — **no CDN in front**, so every viewer downloads from the VPS and every upload goes straight to it.
- One download of an 8.3 MB file: **2.6 MB/s** at first; minutes later the same download crawled at **~30 KB/s**. On the
  server the TCP connection to this client showed a send rate of ~84 kbit/s at rtt 134 ms while the VPS was idle
  (load average 0.00): the path, not the server, was the limit, and it varies a lot over time.
- VPS TCP congestion control: `cubic` (BBR not in `tcp_available_congestion_control`), `tcp_slow_start_after_idle=1`.

**Reading.** The server ingests ~25–2000× faster than this path delivers. Rewriting it in Rust/Go/C++ cannot shorten a
transfer that is waiting on a 0.03–2.6 MB/s path. The levers are on the path: how many connections, retrying cheaply,
sending fewer bytes, and — for downloads — a CDN/QUIC or a better congestion controller on the server.

**Not measured (needs a probe route deployed on the host):** the real *upload* path with 1/2/4/8 connections. The download
probe `experiments/probe-download.mjs` could not finish because the path degraded during the run; rerun it later.

## 2026-10-18 — real path: parallel connections collapse on the direct VPS path, not through Cloudflare

All from the owner's machine, same hour, `curl`, 2 MB ranges unless noted. Control = Cloudflare's speed endpoint.

| path | 1 connection | 2 | 4 | 8 |
|---|---|---|---|---|
| **VPS direct** (fecttral.com, DNS-only, Apache HTTP/1.1) — aggregate KB/s, 3 runs | 1603 / 1633 / 1739 | 150 / 140 / 170 | 3842 / 96 / 410 | – |
| **Cloudflare edge** (control) — aggregate KB/s | 3105 | 4423 | 4039 | 8070 |

Same-files comparison through the *same VPS* (kaw81.com is proxied by Cloudflare, so one hostname can be fetched both
ways: `curl --resolve kaw81.com:443:<origin ip>` bypasses it): 8 workers × 10 fetches of a 128 KB file —
**via Cloudflare 838 and 1272 KB/s; direct to origin 230 and 242 KB/s** (3.5–5× slower direct).

Other facts: VPS → internet is fast (33 MB/s from a Cloudflare test file), the VPS is idle (load 0.00), ping to it is
normal (48–109 ms, 0% loss), the owner's connection to Cloudflare's edge delivers 6.3 MB/s. So the slow part is the
route between this ISP and the VPS, and it behaves very differently for 1 vs several flows.

**Consequences for the engine**

1. **Parallel connections are not safe by default.** On the direct path 2 connections were ~10× *slower* than 1, three runs
   out of three. A fixed "4 connections" default would have made things worse. The adaptive controller now **starts at 1**
   (it used 4 for a while, on simulation evidence alone; the real path overruled that) and doubles only while the rate rises.
2. **Scenario C of the bench models it** (a shared cap divided by 10 as soon as there is more than one connection):
   1 connection 4.8 s, fixed 4 connections 40.1 s, **adaptive 9.1 s** (found that 2 hurt and held at 2→1…). Adaptive costs
   ~2× the best choice here but avoids the 8× loss of the wrong fixed choice.
3. **A CDN in front changes the picture** for this user: parallelism then scales (control above) — adaptive will use it.

Full bench with the new default (single runs; noisy as before):

| scenario | 1 | 2 | 4 | 8 | adaptive |
|---|---|---|---|---|---|
| A per-connection limited, 24 MB | 17.8 s | 9.1 | 4.9 | 3.5 | 5.4 (peak 8) |
| B uplink-bound, 24 MB | 12.4 s | 9.0 | 8.5 | 8.2 | 8.9 (peak 8) |
| C punishes parallel flows, 8 MB | 4.8 s | – | 40.1 | – | 9.1 (peak 2) |

**Not proven:** upload (client → VPS) on the real path; everything above is download or small-file traffic. The pattern is
likely similar (same route) but is unmeasured. A real upload probe needs a sink route deployed on the host.

## 2026-10-18 — the real path stalls instead of just being slow: a stall watchdog

**Observation (real path, downloads from the VPS, owner's machine).** Eight 8 MB fetches in a row: fetch 1–3 got **0 bytes in 15 s**,
4–5 ran at 2.6–2.9 MB/s, 6–7 got 0 bytes again, 8 ran at 4 MB/s. After 70 s idle one fetch moved 8.3 MB in 1.6 s (5.2 MB/s).
So the path is not uniformly slow: **it alternates between full speed and a dead connection**, and a request that
lands on a dead connection just waits. Without a watchdog that wait is the whole TCP/Apache timeout (minutes).

**Change.** `uploadPackage` now aborts a request that makes no progress for `stallMs` (default 8 s; progress = bytes leaving
the socket, so a slow-but-moving upload is never touched) and retries it **at once on a fresh connection** (the first 3
stalled retries have no backoff). Only for transports that report progress (XHR, Node); `fetch` cannot, so it is off there.
The server needs nothing: a chunk is recorded only after its whole body arrived, so an aborted chunk is simply sent again.

**Bench, scenario D** (simulation: 3 MB/s path, 1 in 3 new connections hangs for 20 s before moving a byte, 12 MB file, 2 MB chunks,
4 seeded runs each, same random draws for every strategy at the same run number):

| strategy | no watchdog (mean s) | watchdog 4 s (mean s) | speed-up |
|---|---|---|---|
| 1 connection | 61.3 (46.4, 46.4, 66.2, 86.3) | 22.3 (14.3, 22.2, 30.4, 22.3) | 2.7× |
| 4 connections | 27.2 (22.4, 21.5, 41.5, 23.2) | 13.1 (6.4, 13.5, 25.3, 7.2) | 2.1× |
| adaptive | 33.9 (23.1, 25.0, 43.1, 44.4) | 15.9 (7.1, 16.8, 27.3, 12.5) | 2.1× |

Best vs plain single connection without watchdog: **61.3 s → 13.1 s (4.7× faster)**. Run-to-run spread is large (the draws are random),
so read the ratio, not the decimals.

**Limits.** The stall *probability* and *duration* in the simulation are guesses shaped by the observation above, not measurements;
the stall on the real path was seen on downloads, not uploads. In a browser, XHR progress events are what feed the watchdog;
that path is covered by unit tests with a fake transport, not yet against a real browser on the real path.

## 2026-10-18 — where is the weak link: the VPS, Cloudflare, or the route?

Both ends are in Jakarta (`ipinfo` on the VPS: Hostinger, AS47583, Jakarta), yet from the owner's machine:

- `ping` 30 packets: **avg 118 ms (58–159 ms), 2 lost (6%)**.
- `tracert`: first hops 2–3 ms, then 13 ms at `119.11.187.25`, then **86–162 ms from `119.11.186.76`/`36.50.66.110`** onward, until Hostinger's own
  network (`182.23.9.142` → `2.25.25.12` → VPS). A Jakarta-to-Jakarta path that picks up 100+ ms in the middle is a detour.
- Reverse path (`tracepath` from the VPS to the owner's IP): 3 ms inside Hostinger, then a 118 ms hop (`218.100.36.56`) before reaching the owner's ISP — also a detour.
- The VPS itself is fine: idle (load 0.00), 33 MB/s outbound to a Cloudflare test file, KVM guest, Ubuntu 24.04, 56 pending package updates.

**Reading.** The machine is not the problem; the *route* between this ISP and Hostinger's Jakarta network is (high RTT + loss). With a TCP rule of thumb
(Mathis: rate ≈ MSS / (RTT·√loss)) 1460 B / (0.118 s · √0.06) ≈ **50 KB/s per flow** — the same order as the 20–37 KB/s stalls observed. One 30-packet sample,
so treat it as an explanation that fits, not proof. Cloudflare is the workaround that works because its edge (SIN) peers with the same ISP better.

**Cannot be separated from one vantage point:** whether the bad hop belongs to the owner's ISP/transit or to Hostinger. Test: run the same probe from a different ISP
(phone hotspot on another carrier): fast there ⇒ this ISP's routing; slow there too ⇒ Hostinger's side.

**VPS-side lever that exists:** `tcp_bbr` is available as a module (`tcp_bbr.ko.zst`; kernel 6.8) but not loaded (`tcp_available_congestion_control = reno cubic`). BBR does not
treat loss as congestion, so for *server → client* traffic (viewers downloading the deck, SSE) it typically holds much more throughput on a lossy path than CUBIC. It does nothing
for client → server uploads (the sender there is the client's OS). Not applied; it is a server setting for the owner to decide.

## 2026-10-18 — BBR enabled on the VPS (applied by the owner), download direction

Applied by the owner: `modprobe tcp_bbr`, `/etc/modules-load.d/bbr.conf`, `/etc/sysctl.d/99-bbr.conf` (`default_qdisc=fq`, `tcp_congestion_control=bbr`).
Checked afterwards on the VPS: live value `bbr`, `tcp_bbr` loaded, persisted in both files, nothing later in `sysctl.d` overrides it. (Sockets that
were already open keep their old algorithm; new ones use BBR.)

Same measurement as before from the owner's PC (5 MB of the same 8.3 MB file; 1 stream, then 2 parallel 2.5 MB ranges), 4 runs:

| | 1 stream | 2 parallel streams |
|---|---|---|
| **before BBR** (earlier today, 2 MB ranges) | 1.6–1.7 MB/s (and 0 bytes for 15 s in several runs) | **0.14–0.17 MB/s in 3 of 3 runs** (collapse) |
| **after BBR** | 3.0 / 4.3 / 4.9 / 5.0 MB/s | 5.3 / 5.7 / 6.3 / 4.6 MB/s — **no collapse, no stall in 4 runs** |

**Reading and limits.** The change that matters is that two parallel flows no longer collapse and no request stalled — what BBR is expected to do on a lossy path
(it does not treat loss as congestion). It is **not a controlled A/B**: the path varies by the hour (single streams also reached 2.6–5 MB/s on earlier good runs),
so the single-stream gain is not established; the 2-stream pattern is the stronger signal. BBR changes the server's *sending*, i.e. downloads (viewers fetching a
deck); uploads from the browser are sent by the client's OS and are not affected by it. To make it a real A/B the owner can flip
`sysctl -w net.ipv4.tcp_congestion_control=cubic` for a few minutes, rerun the probe, and flip back.

## Defects found by the tests (kept so they are not reintroduced)

- Two chunks of the same file arriving at once lost one range: the per-file lock was created per request instead of being
  shared. Fixed (module-level keyed mutex); covered by *chunks arrive out of order, in parallel*.
- A server that answers an oversized chunk while the client is still sending it resets the connection, which a client sees
  as a network error. Our own client never sends above `maxChunkBytes`; hosts that expose the endpoint to others should
  expect that behaviour from clients that do.
