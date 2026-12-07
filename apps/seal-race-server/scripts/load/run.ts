/**
 * Capacity run: starts the server (with probe.mjs) on 127.0.0.1:5299 (SEAL_RACE_LOAD_PORT),
 * spawns load generators for each level, discards the warm-up, prints one row per level.
 * A level ending in `q` ("50x10q") is Quick Race mode: rooms x humans players press
 * Quick Race and the server forms the public rooms (per-IP cap lifted: one machine).
 *   node --experimental-strip-types scripts/load/run.ts "25x10,50x10,100x10,50x10q" [seconds=70] [warmup=25] [gens=6]
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const serverDir = resolve(here, '../..');
const [levelsArg = '25x10', secsArg = '70', warmArg = '25', gensArg = '6'] = process.argv.slice(2);
const SECS = Number(secsArg), WARM = Number(warmArg), GENS = Number(gensArg);
const PORT = Number(process.env.SEAL_RACE_LOAD_PORT ?? 5299);
const pct = (a: number[], p: number) => { if (!a.length) return NaN; const s = a.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!; };
const f = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : '-');

console.log('| rooms x humans | ELU avg / max | ELD p99 ms | ping RTT p50 / p99 ms | frame lag p50 / p99 (ticks) | server->client msgs/s per racer | bytes/s per racer | races | drops | errors | RSS MB |');
console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
for (const level of levelsArg.split(',')) {
  const quick = level.endsWith('q');
  const [rooms, humans] = level.replace(/q$/, '').split('x').map(Number) as [number, number];
  const server = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', resolve(here, 'probe.mjs'), 'src/main.ts'], {
    cwd: serverDir,
    env: {
      ...process.env, SEAL_RACE_PORT: String(PORT), SEAL_RACE_MAX_CONNS_PER_IP: '100000', SEAL_RACE_CREATE_BURST: '100000',
      SEAL_RACE_JOIN_BURST: '100000', SEAL_RACE_MAX_ROOMS: '100000', SEAL_RACE_MAX_PRIVATE_ROOMS: '100000', SEAL_RACE_ALLOW_NO_ORIGIN: '1',
      SEAL_RACE_PUB_IP_CAP: '100000', SEAL_RACE_METRICS_PORT: 'off',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const probes: { t: number; elu: number; eldP99: number; rss: number }[] = [];
  server.stderr.on('data', (d: Buffer) => {
    for (const line of d.toString().split('\n')) if (line.startsWith('LOADPROBE ')) probes.push(JSON.parse(line.slice(10)));
  });
  await new Promise((r) => setTimeout(r, 1500));
  const from = Date.now() + WARM * 1000;
  const per = Math.ceil(rooms / GENS);
  const gens: Promise<Record<string, unknown>>[] = [];
  for (let g = 0, left = rooms; left > 0; g++, left -= per) {
    const n = Math.min(per, left);
    gens.push(new Promise((res) => {
      const p = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', resolve(here, 'gen.ts'), `ws://127.0.0.1:${PORT}/ws`, String(n), String(humans), String(SECS), String(from), `g${g}`, quick ? 'quick' : 'private'], { cwd: serverDir, stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      p.stdout.on('data', (d: Buffer) => { out += d.toString(); });
      p.on('exit', () => { const line = out.split('\n').find((l) => l.startsWith('RESULT ')); try { res(line ? JSON.parse(line.slice(7)) : {}); } catch { console.error('bad RESULT line'); res({}); } });
    }));
  }
  const results = await Promise.all(gens);
  server.kill('SIGINT');
  await new Promise((r) => setTimeout(r, 800));
  const sel = probes.filter((p) => p.t >= from);
  const merge = (k: string) => results.flatMap((r) => (r[k] as number[]) ?? []);
  const sum = (k: string) => results.reduce((a, r) => a + ((r[k] as number) ?? 0), 0);
  const span = Math.max(...results.map((r) => (r.span as number) ?? 1));
  const racers = rooms * humans;
  const elus = sel.map((p) => p.elu * 100);
  if (quick) {
    const w = merge('waits'), h = merge('humansPerRace');
    console.error(`  quick ${rooms}x${humans}: press → raceStart p50 ${f(pct(w, 50))} s, p90 ${f(pct(w, 90))} s, max ${f(Math.max(...w))} s (${w.length} players); humans per race mean ${f(h.reduce((a, b) => a + b, 0) / (h.length || 1), 2)} over ${h.length} races`);
  }
  console.log(`| ${quick ? 'quick ' : ''}${rooms} x ${humans} (${racers}) | ${f(elus.reduce((a, b) => a + b, 0) / (elus.length || 1))} % / ${f(Math.max(...elus))} % | ${f(Math.max(...sel.map((p) => p.eldP99)))} | ${f(pct(merge('rtts'), 50))} / ${f(pct(merge('rtts'), 99))} | ${f(pct(merge('lags'), 50), 2)} / ${f(pct(merge('lags'), 99), 2)} | ${f(sum('framesMsgs') / span / racers)} (+${f(sum('otherMsgs') / span / racers, 2)} other) | ${f((sum('framesBytes') + sum('otherBytes')) / span / racers, 0)} | ${sum('races')} | ${sum('drops')} | ${sum('errors')} | ${Math.max(...sel.map((p) => p.rss))} |`);
}
