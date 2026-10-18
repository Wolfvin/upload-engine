// Real-path download probe: fetches a URL with 1/2/4/8 parallel Range requests and prints MB/s.
//   node experiments/probe-download.mjs <url> [runs]
const url = process.argv[2];
const runs = Number(process.argv[3] ?? 3);
if (!url) throw new Error('usage: node probe-download.mjs <url> [runs]');
const head = await fetch(url, { method: 'HEAD' });
const size = Number(head.headers.get('content-length'));
const ranged = head.headers.get('accept-ranges') === 'bytes';
console.log(`size ${(size / 1e6).toFixed(1)} MB, ranges ${ranged}, server ${head.headers.get('server')}, cf-cache ${head.headers.get('cf-cache-status') ?? '-'}`);
const get = async (a, b) => { const r = await fetch(url, { headers: { Range: `bytes=${a}-${b}` }, cache: 'no-store' }); await r.arrayBuffer(); };
for (let run = 1; run <= runs; run++) {
  const row = [];
  for (const n of [1, 2, 4, 8]) {
    const part = Math.floor(size / n);
    const t0 = performance.now();
    await Promise.all(Array.from({ length: n }, (_, i) => get(i * part, i === n - 1 ? size - 1 : (i + 1) * part - 1)));
    const s = (performance.now() - t0) / 1000;
    row.push(`${n}x: ${s.toFixed(2)}s ${(size / 1e6 / s).toFixed(2)}MB/s`);
  }
  console.log(`run ${run}  ${row.join(' | ')}`);
}
