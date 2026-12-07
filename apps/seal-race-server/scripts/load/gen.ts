/**
 * Load generator: `rooms` rooms of `humans` players each, racing back to back
 * like players do (loaded, an input every 0.4–0.9 s tagged for the right tick,
 * a ping every 2 s). Prints one JSON summary line (RESULT ...) when done.
 * Mode `quick`: rooms x humans players press Quick Race instead (the server
 * forms the rooms) and race back to back in their public rooms.
 *   node --experimental-strip-types gen.ts <wsUrl> <rooms> <humans> <seconds> <measureFromEpochMs> <prefix> [private|quick]
 */
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, simFingerprint } from '@kasseal/seal-race-net';

const [url = 'ws://127.0.0.1:5299/ws', roomsArg = '1', humansArg = '10', secsArg = '70', fromArg = '0', prefix = 'g', mode = 'private'] = process.argv.slice(2);
const QUICK = mode === 'quick';
const ROOMS = Number(roomsArg), HUMANS = Number(humansArg), SECS = Number(secsArg), FROM = Number(fromArg);
const TICK_MS = 1000 / 60;

const stats = {
  framesMsgs: 0, framesBytes: 0, otherMsgs: 0, otherBytes: 0, inputs: 0, drops: 0, rtts: [] as number[], lags: [] as number[], races: 0, errors: 0,
  // quick mode: seconds from the press to the first raceStart, and humans per race
  waits: [] as number[], humansPerRace: [] as number[],
};
const racesSeen = new Set<string>();
const measuring = () => Date.now() >= FROM;

class Client {
  ws: WebSocket;
  room: string | null = null;
  race = 0;
  startAt: number | null = null;
  offset = 0;
  bestRtt = Infinity;
  lastRtt = 0;
  seq = 0;
  nextInput = 0;
  ready = false;
  pressedAt = 0;
  waited = false;
  readonly host: boolean;
  readonly name: string;
  readonly roomRef: { code: string | null; members: Client[] };
  constructor(host: boolean, name: string, roomRef: { code: string | null; members: Client[] }) {
    this.host = host;
    this.name = name;
    this.roomRef = roomRef;
    this.ws = new WebSocket(url);
    this.ws.on('message', (d) => this.on(d.toString()));
    this.ws.on('error', () => { stats.errors++; });
  }
  send(m: unknown): void { if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m)); }
  serverNow(): number { return performance.now() + this.offset; }
  on(raw: string): void {
    const m = JSON.parse(raw);
    if (m.t === 'frames') { if (measuring()) { stats.framesMsgs++; stats.framesBytes += raw.length; } }
    else if (measuring()) { stats.otherMsgs++; stats.otherBytes += raw.length; }
    switch (m.t) {
      case 'pong': {
        const now = performance.now();
        const rtt = now - m.c;
        this.lastRtt = rtt;
        if (measuring()) stats.rtts.push(rtt);
        if (rtt <= this.bestRtt * 1.2 || this.bestRtt === Infinity) { this.bestRtt = Math.min(this.bestRtt, rtt); this.offset = m.s - (m.c + rtt / 2); }
        break;
      }
      case 'joined': this.room = m.room.code; if (this.host) this.roomRef.code = m.room.code; break;
      case 'raceLoad': {
        this.race = m.race.id;
        this.startAt = null;
        this.send({ t: 'loaded', race: m.race.id });
        // seat 0's client counts the race (generators share rooms in quick mode; seat 0 is in exactly one of them)
        const k = `${this.room}:${m.race.id}`;
        if (QUICK && m.race.you === 0 && !racesSeen.has(k)) { racesSeen.add(k); stats.races++; stats.humansPerRace.push(m.race.humans.length); }
        break;
      }
      case 'raceStart':
        this.startAt = m.startAt;
        this.nextInput = performance.now() + 3000 + Math.random() * 1000;
        if (this.host && !QUICK) stats.races++;
        if (QUICK && !this.waited) { this.waited = true; stats.waits.push((Date.now() - this.pressedAt) / 1000); }
        break;
      case 'frames':
        if (this.startAt !== null && measuring()) stats.lags.push((this.serverNow() - this.startAt) / TICK_MS - m.upTo);
        break;
      case 'drop': stats.drops++; break;
      case 'raceEnd':
        this.startAt = null;
        // public rooms need no Ready: the room's own timer starts the next race
        if (!QUICK) setTimeout(() => this.send({ t: 'ready', ready: true }), 300 + Math.random() * 300);
        break;
      case 'error': if (m.code !== 'not-ready' && m.code !== 'race-in-progress') stats.errors++; break;
      default: break;
    }
  }
  tick(now: number): void {
    if (this.startAt === null) return;
    if (now >= this.nextInput) {
      this.nextInput = now + 400 + Math.random() * 500;
      const tick = Math.floor((this.serverNow() - this.startAt) / TICK_MS) + 3;
      if (tick < 180) return;
      this.send({ t: 'in', race: this.race, i: [[++this.seq, tick, Math.floor(Math.random() * 3)]] });
      if (measuring()) stats.inputs++;
    }
  }
}

const all: Client[] = [];
/** Wait for a socket to open (at most 10 s; counted as an error otherwise). */
function opened(c: Client): Promise<void> {
  return new Promise<void>((res) => {
    if (c.ws.readyState === WebSocket.OPEN) return res();
    const t = setTimeout(() => { stats.errors++; res(); }, 10_000);
    c.ws.once('open', () => { clearTimeout(t); res(); });
    c.ws.once('error', () => { clearTimeout(t); res(); });
  });
}
async function setupRoom(r: number): Promise<void> {
  const ref = { code: null as string | null, members: [] as Client[] };
  const host = new Client(true, `${prefix}h${r}`, ref);
  all.push(host); ref.members.push(host);
  await opened(host);
  host.send({ t: 'create', v: PROTOCOL_VERSION, fp: simFingerprint(), name: `${prefix}h${r}`.slice(0, 16) });
  for (let i = 0; i < 500 && !ref.code; i++) await new Promise((res) => setTimeout(res, 20));
  if (!ref.code) { stats.errors++; return; }
  for (let i = 1; i < HUMANS; i++) {
    const c = new Client(false, `${prefix}${r}x${i}`, ref);
    all.push(c); ref.members.push(c);
    await opened(c);
    c.send({ t: 'join', v: PROTOCOL_VERSION, fp: simFingerprint(), room: ref.code, name: `${prefix}${r}x${i}`.slice(0, 16) });
  }
  await new Promise((res) => setTimeout(res, 300));
  for (const c of ref.members) c.send({ t: 'ready', ready: true });
  // the host keeps asking to start; the server refuses until everyone is ready
  setInterval(() => { if (host.startAt === null) host.send({ t: 'start' }); }, 700);
}

/** Quick mode: every player presses Quick Race (spread over a few seconds, like a crowd arriving). */
async function setupQuick(): Promise<void> {
  const ref = { code: null as string | null, members: [] as Client[] };
  const n = ROOMS * HUMANS;
  for (let i = 0; i < n; i++) {
    const c = new Client(false, `${prefix}q${i}`, ref);
    all.push(c);
    await opened(c);
    c.pressedAt = Date.now();
    c.send({ t: 'queue', v: PROTOCOL_VERSION, fp: simFingerprint(), name: `${prefix}q${i}`.slice(0, 16) });
    if (i % 10 === 9) await new Promise((res) => setTimeout(res, 20));
  }
}

const t0 = Date.now();
// the run ends on time even if a room's setup stalls
setTimeout(() => finish(), SECS * 1000);
if (QUICK) await setupQuick();
else for (let r = 0; r < ROOMS; r++) { await setupRoom(r); }
setInterval(() => { for (const c of all) c.send({ t: 'ping', c: Math.round(performance.now()), rtt: Math.round(c.lastRtt) }); }, 2000);
setInterval(() => { const now = performance.now(); for (const c of all) c.tick(now); }, 20);
function finish(): void {
  const span = (Date.now() - Math.max(FROM, t0)) / 1000;
  // keep the line small: an even sample of at most 4,000 values per series
  const thin = (xs: number[]) => (xs.length <= 4000 ? xs : xs.filter((_, i) => i % Math.ceil(xs.length / 4000) === 0));
  const out = { ...stats, rtts: thin(stats.rtts).map((x) => Math.round(x * 100) / 100), lags: thin(stats.lags).map((x) => Math.round(x * 100) / 100), span, clients: all.length };
  process.stdout.write(`RESULT ${JSON.stringify(out)}\n`, () => process.exit(0));
}
