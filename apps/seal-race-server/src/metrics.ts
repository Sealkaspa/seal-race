/**
 * A tiny Prometheus registry (text format 0.0.4): counters, gauges and
 * fixed-bucket histograms, with optional labels. No dependency.
 */

type Labels = Readonly<Record<string, string>>;

function labelKey(l: Labels | undefined): string {
  if (!l) return '';
  const keys = Object.keys(l).sort();
  if (keys.length === 0) return '';
  return `{${keys.map((k) => `${k}="${String(l[k]).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`).join(',')}}`;
}

interface Metric {
  render(): string;
}

export class Counter implements Metric {
  private readonly values = new Map<string, number>();
  readonly name: string;
  readonly help: string;
  constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
  }
  inc(by = 1, labels?: Labels): void {
    const k = labelKey(labels);
    this.values.set(k, (this.values.get(k) ?? 0) + by);
  }
  get(labels?: Labels): number {
    return this.values.get(labelKey(labels)) ?? 0;
  }
  get size(): number {
    return this.values.size;
  }
  render(): string {
    let s = `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} counter\n`;
    if (this.values.size === 0) s += `${this.name} 0\n`;
    for (const [k, v] of this.values) s += `${this.name}${k} ${v}\n`;
    return s;
  }
}

export class Gauge implements Metric {
  private readonly values = new Map<string, number>();
  readonly name: string;
  readonly help: string;
  private readonly collect: (() => void) | undefined;
  constructor(name: string, help: string, collect?: () => void) {
    this.name = name;
    this.help = help;
    this.collect = collect;
  }
  set(v: number, labels?: Labels): void {
    this.values.set(labelKey(labels), v);
  }
  render(): string {
    this.collect?.();
    let s = `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} gauge\n`;
    if (this.values.size === 0) s += `${this.name} 0\n`;
    for (const [k, v] of this.values) s += `${this.name}${k} ${Number.isFinite(v) ? v : 0}\n`;
    return s;
  }
}

export class Histogram implements Metric {
  readonly name: string;
  readonly help: string;
  readonly buckets: readonly number[];
  private readonly counts: number[];
  private sum = 0;
  private count = 0;
  constructor(name: string, help: string, buckets: readonly number[]) {
    this.name = name;
    this.help = help;
    this.buckets = buckets.slice().sort((a, b) => a - b);
    this.counts = this.buckets.map(() => 0);
  }
  observe(v: number): void {
    if (!Number.isFinite(v)) return;
    this.sum += v;
    this.count++;
    for (let i = 0; i < this.buckets.length; i++) if (v <= this.buckets[i]!) this.counts[i]!++;
  }
  get total(): number {
    return this.count;
  }
  render(): string {
    let s = `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} histogram\n`;
    this.buckets.forEach((b, i) => { s += `${this.name}_bucket{le="${b}"} ${this.counts[i]}\n`; });
    s += `${this.name}_bucket{le="+Inf"} ${this.count}\n${this.name}_sum ${this.sum}\n${this.name}_count ${this.count}\n`;
    return s;
  }
}

/** A histogram split by a small label set (each label value set keeps its own buckets). */
export class LabeledHistogram implements Metric {
  readonly name: string;
  readonly help: string;
  readonly buckets: readonly number[];
  private readonly series = new Map<string, { counts: number[]; sum: number; count: number }>();
  constructor(name: string, help: string, buckets: readonly number[]) {
    this.name = name;
    this.help = help;
    this.buckets = buckets.slice().sort((a, b) => a - b);
  }
  observe(v: number, labels: Labels): void {
    if (!Number.isFinite(v)) return;
    const k = labelKey(labels);
    let s = this.series.get(k);
    if (!s) this.series.set(k, (s = { counts: this.buckets.map(() => 0), sum: 0, count: 0 }));
    s.sum += v;
    s.count++;
    for (let i = 0; i < this.buckets.length; i++) if (v <= this.buckets[i]!) s.counts[i]!++;
  }
  total(labels: Labels): number {
    return this.series.get(labelKey(labels))?.count ?? 0;
  }
  get seriesCount(): number {
    return this.series.size;
  }
  render(): string {
    let out = `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} histogram\n`;
    for (const [k, s] of this.series) {
      const inner = k ? k.slice(1, -1) + ',' : '';
      this.buckets.forEach((b, i) => { out += `${this.name}_bucket{${inner}le="${b}"} ${s.counts[i]}\n`; });
      out += `${this.name}_bucket{${inner}le="+Inf"} ${s.count}\n${this.name}_sum${k} ${s.sum}\n${this.name}_count${k} ${s.count}\n`;
    }
    return out;
  }
}

export class Registry {
  private readonly metrics: Metric[] = [];
  counter(name: string, help: string): Counter {
    const m = new Counter(name, help);
    this.metrics.push(m);
    return m;
  }
  gauge(name: string, help: string, collect?: () => void): Gauge {
    const m = new Gauge(name, help, collect);
    this.metrics.push(m);
    return m;
  }
  histogram(name: string, help: string, buckets: readonly number[]): Histogram {
    const m = new Histogram(name, help, buckets);
    this.metrics.push(m);
    return m;
  }
  labeledHistogram(name: string, help: string, buckets: readonly number[]): LabeledHistogram {
    const m = new LabeledHistogram(name, help, buckets);
    this.metrics.push(m);
    return m;
  }
  /** Number of label sets across every metric (a cardinality guard for tests). */
  get counterSeries(): number {
    let n = 0;
    for (const m of this.metrics) if (m instanceof Counter) n += m.size;
    return n;
  }
  render(): string {
    return this.metrics.map((m) => m.render()).join('');
  }
}

/** Every metric the game server exports. One instance per process (per RoomManager in tests). */
export class ServerMetrics {
  readonly registry = new Registry();
  readonly racesStarted = this.registry.counter('seal_race_races_started_total', 'Races whose clock started.');
  readonly racesFinished = this.registry.counter('seal_race_races_finished_total', 'Races the sim finished.');
  readonly roomsCreated = this.registry.counter('seal_race_rooms_created_total', 'Rooms created.');
  readonly roomsClosed = this.registry.counter('seal_race_rooms_closed_total', 'Rooms closed, by reason.');
  readonly ticks = this.registry.counter('seal_race_ticks_total', 'Race ticks stepped (all rooms).');
  /** How late a tick was stepped after its due time on the server clock. */
  readonly tickLateMs = this.registry.histogram('seal_race_tick_late_ms', 'Delay between a tick being due and stepped, ms.', [1, 2, 4, 8, 17, 33, 67, 133, 250]);
  readonly tickSlips = this.registry.counter('seal_race_tick_slips_total', 'Ticks stepped one or more ticks late (17 ms+).');
  readonly pumpMs = this.registry.histogram('seal_race_pump_duration_ms', 'Duration of one pump (all rooms), ms.', [0.1, 0.25, 0.5, 1, 2, 4, 8, 16, 33]);
  readonly msgsOut = this.registry.counter('seal_race_ws_messages_out_total', 'WebSocket messages sent, by type.');
  readonly bytesOut = this.registry.counter('seal_race_ws_bytes_out_total', 'WebSocket payload bytes sent.');
  readonly msgsIn = this.registry.counter('seal_race_ws_messages_in_total', 'WebSocket messages received.');
  readonly bytesIn = this.registry.counter('seal_race_ws_bytes_in_total', 'WebSocket payload bytes received.');
  readonly inputs = this.registry.counter('seal_race_inputs_total', 'Race inputs, by result (ok, late, dup, drop).');
  readonly resyncs = this.registry.counter('seal_race_resyncs_total', 'Snapshots sent after a client hash mismatch (each is one mismatch).');
  readonly socketsTerminated = this.registry.counter('seal_race_sockets_terminated_total', 'Sockets closed by the server, by reason.');
  readonly rateLimited = this.registry.counter('seal_race_rate_limited_total', 'Requests refused by a rate limit, by kind.');
  // client end-of-race reports
  readonly clientReports = this.registry.counter('seal_race_client_reports_total', 'Client end-of-race reports, by quality tier.');
  readonly clientFpsAvg = this.registry.histogram('seal_race_client_fps_avg', 'Client average fps over a race.', [10, 15, 20, 25, 30, 40, 50, 55, 58, 62, 90, 120, 144]);
  readonly clientFpsLow = this.registry.histogram('seal_race_client_fps_low1', 'Client 1 % low fps over a race.', [5, 10, 15, 20, 25, 30, 40, 50, 55, 58, 62, 90]);
  readonly clientRtt = this.registry.histogram('seal_race_client_rtt_ms', 'Client median WebSocket RTT over a race, ms.', [10, 20, 30, 50, 75, 100, 150, 200, 300, 500]);
  readonly clientRttP99 = this.registry.histogram('seal_race_client_rtt_p99_ms', 'Client p99 WebSocket RTT over a race, ms.', [10, 20, 30, 50, 75, 100, 150, 200, 300, 500, 1000]);
  readonly clientRollbacks = this.registry.histogram('seal_race_client_rollbacks', 'Client rollbacks per race.', [0, 10, 25, 50, 100, 200, 400, 800]);
  readonly clientMismatches = this.registry.counter('seal_race_client_hash_mismatches_total', 'Hash mismatches reported by clients at race end.');
  // adaptive quality (aggregate only: each field is counted on its own or with one other coarse field,
  // so the counters never rebuild a per-player record; no GPU names, no ids)
  readonly clientTier = this.registry.counter('seal_race_client_tier_total', 'Client races by quality tier and who chose it (auto, user, url).');
  readonly clientGpu = this.registry.counter('seal_race_client_gpu_class_total', 'Client races by coarse GPU family and whether the ladder ended in its demotion zone (deep).');
  readonly clientRefresh = this.registry.counter('seal_race_client_refresh_total', 'Client races by display refresh bucket (Hz) and frame cap (0 or 30).');
  readonly clientFpsLowByTier = this.registry.labeledHistogram('seal_race_client_fps_low1_by_tier', 'Client 1 % low fps over a race, by tier.', [5, 10, 15, 20, 25, 30, 40, 50, 55, 58, 62, 90]);
  readonly clientRungMax = this.registry.histogram('seal_race_client_rung_max', 'Deepest runtime-ladder rung in a race (0 = full tier).', [0, 1, 2, 3, 4, 5, 6, 8, 10]);
  readonly clientRungP50 = this.registry.histogram('seal_race_client_rung_p50', 'Median runtime-ladder rung over a race.', [0, 1, 2, 3, 4, 5, 6, 8, 10]);
  readonly clientScale = this.registry.histogram('seal_race_client_render_scale10', 'Render scale x10 at race end.', [5, 6, 7, 8, 9, 10]);
  readonly clientMissPct = this.registry.histogram('seal_race_client_miss_pct', '% of frames over 1.25x the target frame time.', [0, 1, 2, 5, 10, 15, 25, 50, 100]);
  readonly clientProbe = this.registry.histogram('seal_race_client_probe720_ms10', 'Lobby probe predicted 720p frame time x10 (ms).', [10, 20, 40, 60, 80, 120, 160, 250, 400, 800]);
  readonly clientMem = this.registry.histogram('seal_race_client_device_memory_gb', 'navigator.deviceMemory (GB) where the browser reports it.', [1, 2, 4, 8, 16]);
  readonly clientCores = this.registry.histogram('seal_race_client_cores', 'Logical cores, capped at 16.', [2, 4, 6, 8, 12, 16]);
  // live gauges (filled by the collector set in RoomManager)
  readonly rooms = this.registry.gauge('seal_race_rooms', 'Open rooms, by state.');
  readonly players = this.registry.gauge('seal_race_players', 'Players in rooms (connected or within the reconnect grace).');
  readonly racing = this.registry.gauge('seal_race_racers', 'Players with a seat in a running race.');
  readonly sockets = this.registry.gauge('seal_race_sockets', 'Open WebSocket connections.');
  readonly maxRooms = this.registry.gauge('seal_race_rooms_max', 'The room cap (SEAL_RACE_MAX_ROOMS).');
  readonly elu = this.registry.gauge('seal_race_event_loop_utilization', 'Event-loop utilisation since the last scrape (0..1).');
  readonly eldP99 = this.registry.gauge('seal_race_event_loop_delay_p99_ms', 'Event-loop delay p99 since the last scrape, ms.');
  readonly memory = this.registry.gauge('seal_race_memory_bytes', 'Process memory, by kind (rss, heap_used).');
  // public matchmaking (Quick Race)
  readonly mmQueued = this.registry.counter('seal_race_mm_queue_total', 'Quick Race presses accepted (placed or put on the wait list).');
  readonly mmPlaced = this.registry.counter('seal_race_mm_placed_total', 'Quick Race placements, by how (existing = a filling room, new = a new room, backfill = a room between races).');
  readonly mmWait = this.registry.histogram('seal_race_mm_wait_seconds', 'Quick Race press to raceStart, seconds.', [5, 10, 15, 20, 30, 40, 50, 60, 75, 90, 120, 180]);
  readonly mmHumansPerRace = this.registry.histogram('seal_race_mm_humans_per_race', 'Humans in a public race at its start.', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  readonly mmRooms = this.registry.gauge('seal_race_mm_rooms', 'Public rooms, by phase.');
  readonly mmWaitlist = this.registry.gauge('seal_race_mm_waitlist', 'Quick Race players with no seat (the server is at its room cap).');
  readonly mmCancels = this.registry.counter('seal_race_mm_cancels_total', 'Players who left the wait list or a public room before its race started, by phase.');
  readonly mmStartNow = this.registry.counter('seal_race_mm_start_now_total', 'Public races moved up because every human pressed Start now.');
  readonly mmAfkRemoved = this.registry.counter('seal_race_mm_afk_removed_total', 'Humans removed from a public room after races with no input.');
  readonly mmCooldowns = this.registry.counter('seal_race_mm_cooldowns_total', 'Quick Race cool-downs started (repeated leaves just before the start).');
  readonly mmCooldownRefused = this.registry.counter('seal_race_mm_cooldown_refused_total', 'Quick Race presses refused during a cool-down.');
  readonly mmStartFailed = this.registry.counter('seal_race_mm_start_failed_total', 'Public rooms that locked but never reached raceStart, by reason (empty, shutdown, expired).');
  readonly mmMerges = this.registry.counter('seal_race_mm_merges_total', 'Public rooms merged into another between races.');
  readonly mmMergedPlayers = this.registry.counter('seal_race_mm_merged_players_total', 'Humans moved by a merge.');
  // CHAT
  readonly chatMessages = this.registry.counter('seal_race_chat_messages_total', 'Chat lines sent, by kind (typed, quick, emote) and room kind.');
  readonly chatRefused = this.registry.counter('seal_race_chat_refused_total', 'Chat lines not sent, by reason (blocked, link, address, seed, rate, muted …).');
  readonly chatMasked = this.registry.counter('seal_race_chat_masked_total', 'Typed chat lines sent with a masked word.');
  readonly chatMutes = this.registry.counter('seal_race_chat_mutes_total', 'Automatic chat mutes started.');
  readonly roomsPrivateRefused = this.registry.counter('seal_race_private_rooms_refused_total', 'Private room creations refused at the private-room budget (SEAL_RACE_MAX_PRIVATE_ROOMS).');
}
