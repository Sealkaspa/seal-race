// Preload for the server under load: every 5 s prints one line
//   LOADPROBE {"t":..,"elu":..,"eldP99":..,"rss":..,"heap":..}
// (event-loop utilisation, event-loop delay p99 in ms, memory in MB).
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const h = monitorEventLoopDelay({ resolution: 5 });
h.enable();
let last = performance.eventLoopUtilization();
setInterval(() => {
  const now = performance.eventLoopUtilization();
  const d = performance.eventLoopUtilization(now, last);
  last = now;
  const m = process.memoryUsage();
  process.stderr.write(`LOADPROBE ${JSON.stringify({
    t: Date.now(),
    elu: d.utilization,
    eldP99: h.percentile(99) / 1e6,
    rss: Math.round(m.rss / 1048576),
    heap: Math.round(m.heapUsed / 1048576),
  })}\n`);
  h.reset();
}, 5000).unref();
