/**
 * Race on Kaspa load and chaos run. Default: entirely in memory against the FakeNode on a simulated clock (nothing leaves the
 * machine, no key of value). It drives the server's real chain modules (deposit registry, relay checks, relay,
 * fallback ladder) with scripted tabs: R rooms × H players, each deposit a fresh test key, every move its own record
 * (the default rung) or one record per window when the ladder steps a room down.
 *
 *   node --experimental-strip-types scripts/chain-load/run.ts [scenario] [--rooms 10] [--humans 10] [--secs 180]
 *     [--tps-max 60] [--accept-ms 1100] [--node-tps 0] [--json]
 *
 * Scenarios:
 *   baseline    10 rooms × 10 players racing; the node accepts every transaction after ~1.1 s
 *   node-down   the node goes down for 30 s in the middle of the run, then comes back
 *   slow-node   acceptance takes 4 s (and submits are slower) for the middle third of the run
 *   capped      the node takes at most --node-tps submits per second (default 40): the relay's cap and the ladder
 *   all         every scenario in turn
 *
 * Real node (testnet-10 only, never mainnet; not enabled in this build): `--node ws://<tn10 node>:17210`
 * together with `--network testnet-10 --fund-key <file> --yes-testnet` would fund each tab's deposit from a faucet
 * key and send real records through `WrpcJsonNode`. This script refuses that mode unless every flag is present and
 * the network is testnet-10, and it is not part of any test.
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';
import {
  DEPOSIT_MIN, buildRecord, depositScript, encodeMoves, fromHex, newSecretKey, p2pkAddress, randomBytes16, signInput, toHex, toWire, xOnlyPublicKey,
} from '@kasseal/seal-race-net/chain';
import type { DepositCoin } from '@kasseal/seal-race-net/chain';
import type { ServerMsg } from '@kasseal/seal-race-net';
import { loadChainConfig } from '../../src/identity/chain/config.ts';
import { ChainGame } from '../../src/identity/chain/game.ts';
import { FakeNode } from '../../src/identity/chain/fakeNode.ts';
import { IdentityStore } from '../../src/identity/store.ts';

const NET = 'testnet-10';
const args = process.argv.slice(2);
const flag = (name: string, def: string): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1]! : def;
};
const scenarioArg = args.find((a) => !a.startsWith('--') && !/^\d/.test(a)) ?? 'baseline';
const ROOMS = Number(flag('rooms', '10'));
const HUMANS = Number(flag('humans', '10'));
const SECS = Number(flag('secs', '180'));
const TPS_MAX = Number(flag('tps-max', '60'));
const ACCEPT_MS = Number(flag('accept-ms', '1100'));
const JSON_OUT = args.includes('--json');

if (args.includes('--node')) {
  const ok = flag('network', '') === 'testnet-10' && args.includes('--yes-testnet') && flag('fund-key', '') !== '';
  console.error(ok
    ? 'Real-node mode (testnet-10 only) is not enabled in this build: remove this guard in a reviewed change to use it.'
    : 'Refused: real-node mode needs --network testnet-10 --fund-key <file> --yes-testnet (never mainnet).');
  process.exit(2);
}

/** A scripted tab: one deposit, a session key, its own view of the coin head, presses at ~0.75 per second. */
class Tab {
  readonly secret = newSecretKey();
  readonly session = newSecretKey();
  readonly address = p2pkAddress(xOnlyPublicKey(this.secret), NET);
  head: DepositCoin | null = null;
  pending = 0;
  queued: [number, number][] = [];
  k = 0;
  lastWindowAt = 0;
  sent = 0;
  refused = new Map<string, number>();
  nextPressAt = 0;
}

interface Result {
  scenario: string;
  rooms: number;
  humans: number;
  secs: number;
  submitted: number;
  landed: number;
  lost: number;
  refused: Record<string, number>;
  landingP50: number;
  landingP95: number;
  peakTps: number;
  rungChanges: number;
  finalRungs: Record<number, number>;
  eventLoopP99Ms: number;
}

async function run(scenario: string): Promise<Result> {
  const now = { t: 0 };
  const node = new FakeNode({ clock: () => now.t, acceptMs: ACCEPT_MS, maxTps: scenario === 'capped' ? Number(flag('node-tps', '40')) : Number(flag('node-tps', '0')) });
  const store = new IdentityStore('');
  const cfg = loadChainConfig({ SEAL_RACE_ON_CHAIN: '1', SEAL_RACE_CHAIN_TPS_MAX: String(TPS_MAX), SEAL_RACE_CHAIN_QUEUE: '5000' }, true);
  const game = new ChainGame(cfg, { db: store.db, store, node, network: NET, clock: () => now.t, fundingLookup: (t) => node.txOutputs(t) });
  let rungChanges = 0;
  const tabs = new Map<string, Tab>();
  const rooms: { code: string; tabs: Tab[]; raceId: Uint8Array; rung: number }[] = [];
  game.host = {
    sendTo: (address: string, msg: ServerMsg) => {
      const tab = tabs.get(address);
      if (!tab) return;
      if (msg.t === 'chainLanded') tab.pending = Math.max(0, tab.pending - 1);
      if (msg.t === 'chainAck' && !msg.ok) {
        tab.pending = Math.max(0, tab.pending - 1);
        // the tab rebuilds from the server's view of its coin
        const d = game.registry.openOf(address);
        tab.head = d?.head ?? null;
      }
    },
    sendRoom: (code: string, msg: ServerMsg) => {
      if (msg.t !== 'chainCadence') return;
      rungChanges++;
      const r = rooms.find((x) => x.code === code);
      if (r) r.rung = msg.ms;
    },
  };
  // deposits: each tab funds 0.5 KAS (accepted at once by the fake node) and registers it
  for (let i = 0; i < ROOMS; i++) {
    const code = `ROOM${i}`;
    const list: Tab[] = [];
    for (let h = 0; h < HUMANS; h++) {
      const tab = new Tab();
      const state = { sessionKey: xOnlyPublicKey(tab.session), ownerPk: xOnlyPublicKey(tab.secret), depositId: randomBytes16(), expiryDaa: node.daa + 864_000n };
      const txid = toHex(randomBytes16()) + toHex(randomBytes16());
      node.fund(depositScript(state), DEPOSIT_MIN * 4n, txid);
      const d = await game.registry.register({ address: tab.address, txid, depositId: toHex(state.depositId), sessionPk: toHex(state.sessionKey), expiryDaa: state.expiryDaa.toString() });
      tab.head = d.head;
      tab.nextPressAt = Math.random() * 1_500;
      tabs.set(tab.address, tab);
      list.push(tab);
    }
    const seats = game.raceStart(code, 1, list.map((t, seat) => ({ seat, address: t.address })), () => Math.floor((now.t / 1000) * 60));
    rooms.push({ code, tabs: list, raceId: fromHex(seats.get(0)!.raceId), rung: seats.get(0)!.cadenceMs });
  }
  const eld = monitorEventLoopDelay({ resolution: 10 });
  eld.enable();
  let peak = 0;
  const STEP = 50;
  for (now.t = 0; now.t < SECS * 1000; now.t += STEP) {
    const third = (SECS * 1000) / 3;
    if (scenario === 'node-down') node.setDown(now.t >= SECS * 500 - 15_000 && now.t < SECS * 500 + 15_000);
    if (scenario === 'slow-node') node.acceptMs = now.t >= third && now.t < 2 * third ? 4_000 : ACCEPT_MS;
    for (const room of rooms) {
      for (const [seat, tab] of room.tabs.entries()) {
        // presses: ~0.75 a second, each a (tick, action)
        while (now.t >= tab.nextPressAt) {
          tab.queued.push([Math.floor((tab.nextPressAt / 1000) * 60) % 10_900, Math.floor(Math.random() * 6)]);
          tab.nextPressAt += 600 + Math.random() * 1_400;
        }
        const window = room.rung;
        const due = window === 0 ? tab.queued.length > 0 : now.t - tab.lastWindowAt >= window && tab.queued.length > 0;
        // more than 3 pending: hold and merge (catch-up), as the tab does
        if (!due || tab.pending > 3 || !tab.head || !node.up) continue;
        const take = window === 0 ? tab.queued.splice(0, 1) : tab.queued.splice(0, 77);
        tab.lastWindowAt = now.t;
        let built;
        try {
          built = buildRecord({ coin: tab.head, payload: encodeMoves({ raceId: room.raceId, seat, k: tab.k++ & 0xffff, moves: take.sort((a, b) => a[0] - b[0]).map(([tick, action]) => ({ tick, action })) }) });
        } catch {
          continue; // the coin reached its floor: recording paused
        }
        const tx = signInput(built.tx, 0, tab.session);
        let acked: ServerMsg | null = null;
        game.onTx({ address: tab.address, playerId: tab.address, room: room.code, seat }, { t: 'chainTx', kind: 'batch', id: tab.sent++, race: 1, tx: toWire(tx) }, (m) => { acked = m; });
        const a = acked as ServerMsg | null;
        if (a && a.t === 'chainAck' && a.ok) {
          tab.head = built.next!;
          tab.pending++;
        } else if (a && a.t === 'chainAck') {
          tab.refused.set(a.reason ?? '?', (tab.refused.get(a.reason ?? '?') ?? 0) + 1);
          tab.queued.unshift(...take);
        }
      }
    }
    game.relay.pump(now.t);
    await new Promise<void>((r) => setImmediate(r));
    node.step(now.t);
    if (now.t % 1_000 === 0) {
      game.tick(now.t);
      peak = Math.max(peak, game.ladder.tps(now.t));
    }
  }
  eld.disable();
  const refused: Record<string, number> = {};
  for (const tab of tabs.values()) for (const [k, v] of tab.refused) refused[k] = (refused[k] ?? 0) + v;
  const p = game.relay.landingPercentiles();
  const s = game.relay.stats;
  return {
    scenario, rooms: ROOMS, humans: HUMANS, secs: SECS, submitted: s.submitted, landed: s.landed, lost: s.rejected + s.dropped + s.nodeDown, refused,
    landingP50: p.p50, landingP95: p.p95, peakTps: Math.round(peak * 10) / 10, rungChanges, finalRungs: game.ladder.histogram(),
    eventLoopP99Ms: Math.round(eld.percentile(99) / 1e4) / 100,
  };
}

const scenarios = scenarioArg === 'all' ? ['baseline', 'node-down', 'slow-node', 'capped'] : [scenarioArg];
const rows: Result[] = [];
for (const sc of scenarios) rows.push(await run(sc));
if (JSON_OUT) console.log(JSON.stringify(rows, null, 1));
else {
  console.log('| scenario | rooms x humans | s | submitted | landed | lost | refused | landing p50 / p95 ms | peak tx/s | rung changes | rooms per rung (0/1/3/6/12 s) | ELD p99 ms |');
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of rows) {
    const rf = Object.entries(r.refused).map(([k, v]) => `${k} ${v}`).join(', ') || '0';
    const rungs = [0, 1000, 3000, 6000, 12000].map((k) => r.finalRungs[k] ?? 0).join('/');
    console.log(`| ${r.scenario} | ${r.rooms}x${r.humans} | ${r.secs} | ${r.submitted} | ${r.landed} | ${r.lost} | ${rf} | ${r.landingP50} / ${r.landingP95} | ${r.peakTps} | ${r.rungChanges} | ${rungs} | ${r.eventLoopP99Ms} |`);
  }
}
