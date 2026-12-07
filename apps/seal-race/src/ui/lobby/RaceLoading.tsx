/**
 * The lobby → race loading screen: one of the painted loading
 * screens, full bleed (alternating per race), drifting slowly (Ken Burns)
 * under a light snowfall. The art already holds the seal, the DAG and the
 * Kaspa coin, so the UI stays out of their way: the title in the open sky
 * (upper left), a slim DAG-styled progress bar at the bottom ("Confirming
 * blocks… n / 50": gold-edged teal blocks fill left to right, linked by thin
 * strands; a nod to Kaspa's 10 blocks a second), the tip and the racers in
 * compact chips in the bottom corners. No 3-D canvas: the race scene builds
 * behind a plain DOM screen.
 *
 * Progress is real work: asset loads, then the race scene's compile and
 * first frames; room races hand off on the server's GO clock. Timing and
 * the hand-off: lobby/loading.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import { useUi } from '../../store';
import { trackBrand } from '../brand';
import { RULES, TICK_HZ } from '../../game/sim';
import { LOADING_BLOCKS, assetFraction, endRaceLoading, raceHold, useLoading } from '../../lobby/loading';
import { launchRace, useLobby } from '../../lobby/store';
import { netGoAt, netReportLoaded } from '../../lobby/netBackend';
import { bodyHex } from '../../lobby/types';
import { raceWarmReady } from '../../render/warm';
import { assetUrl } from '../../render/assets';
import { FLAGS } from '../../chain/flags';

/**
 * A painted coin's face that shows the official Kaspa logo file (public/brand/kaspa-logo-official.png) instead of the
 * K painted into the art: a disc in the coin's own colour covers the painted mark, and the official file is laid on
 * it with multiply (its pale disc vanishes into the coin, its black mark stays), never redrawn. Position and size in
 * percent of the picture; `rot` turns the ellipse with the coin's tilt.
 */
interface CoinFace { x: number; y: number; w: number; h: number; rot: number; face: 'gold' | 'teal' }

/** The painted screens. `pos` keeps the seal and coin in frame from 16:10 to 21:9; `layout` says where the UI may sit. */
const ARTS: readonly { src: string; pos: string; layout: string; size: [number, number]; coin?: CoinFace }[] = [
  { src: assetUrl('ui/loading-01.webp'), pos: '68% 55%', layout: 'dag', size: [2560, 1429], coin: { x: 85.12, y: 41.3, w: 13.2, h: 23.6, rot: 0, face: 'teal' } },
  { src: assetUrl('ui/loading-02.webp'), pos: '50% 24%', layout: 'nose', size: [2560, 1429], coin: { x: 49.6, y: 19.1, w: 11.6, h: 25.4, rot: -9, face: 'gold' } },
  // the seals' ice floe at dawn: seals fill the lower middle, so the progress sits top right in the open sky
  { src: assetUrl('ui/loading-03.webp'), pos: '50% 62%', layout: 'nose', size: [2560, 1429] },
  // the tube under the DAG ice (its painted progress bar cropped off): open water below for the progress
  { src: assetUrl('ui/loading-04.webp'), pos: '40% 55%', layout: 'dag', size: [2560, 1298] },
];

const OFFICIAL_LOGO = assetUrl('brand/kaspa-logo-official.png');

/**
 * The picture laid out like `object-fit: cover` with its object-position, as a box of the picture's own size
 * (so the coin overlay sits on the painted coin at any window shape). The Ken Burns drift moves both together.
 */
function ArtFrame({ art }: { art: (typeof ARTS)[number] }) {
  const [box, setBox] = useState<{ w: number; h: number }>(() => ({ w: typeof innerWidth === 'number' ? innerWidth : 1440, h: typeof innerHeight === 'number' ? innerHeight : 900 }));
  useEffect(() => {
    const on = () => setBox({ w: innerWidth, h: innerHeight });
    addEventListener('resize', on);
    return () => removeEventListener('resize', on);
  }, []);
  const [W, H] = art.size;
  const k = Math.max(box.w / W, box.h / H);
  const [px, py] = art.pos.split(' ').map((v) => parseFloat(v) / 100) as [number, number];
  const fw = W * k, fh = H * k;
  const left = (box.w - fw) * px, top = (box.h - fh) * py;
  const c = art.coin;
  return (
    <div className="rl-frame" style={{ left, top, width: fw, height: fh }}>
      <img src={art.src} alt="" draggable={false} />
      {c && (
        <div className={`rl-coin rl-coin-${c.face}`} style={{ left: `${c.x}%`, top: `${c.y}%`, width: `${c.w}%`, height: `${c.h}%`, transform: `translate(-50%, -50%) rotate(${c.rot}deg)` }}>
          <img src={OFFICIAL_LOGO} alt="" draggable={false} />
        </div>
      )}
    </div>
  );
}

/** The eased progress shown (0..1). */
const shown = { value: 0 };

const FADE_IN_MS = 450;
const FADE_OUT_MS = 700;
/** Room races: leave the loading screen this long before GO (the sim's 3-2-1 is the last 3 s). */
const OUT_BEFORE_GO_MS = 4000;
/** Offline: show the DAG at least this long. */
const MIN_SHOW_MS = 2400;

const TIPS = [
  `Grab ${RULES.CHARGE_PARTS} gold fish for a boost charge`,
  'Space = Hop: jump over a gap, a block or a seal',
  `↑ spends a charge: ${Math.round(RULES.BOOST_TICKS / TICK_HZ)} s of boost`,
  '← → change lanes; steer into a seal to bump it',
  'Hold Shift behind a seal to ride the Seal Train',
  'Grab a snowball on the track, then press E to throw it at the seal ahead',
  'Teal fish give a whole charge and a free boost',
];

// ------------------------------------------------------------------ controller

/** True once the race scene's driver has restarted its frame count, run ~12 frames and finished its warm-up. */
function useSceneWatch(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    type Info = { frames?: number } | undefined;
    const read = () => (window as unknown as { __sealRace?: Info }).__sealRace?.frames;
    let last = read() ?? Infinity;
    let reset = last === Infinity;
    const since = performance.now();
    const id = setInterval(() => {
      if (useUi.getState().screen !== 'race') return;
      const f = read();
      if (f === undefined) return;
      if (f < last) reset = true;
      last = f;
      // ready = the scene's warm-up (programs, geometry, textures; render/warm.ts) is done and it has
      // really drawn a few frames; safety caps (frames, 12 s) so a stuck warm-up can never hold the start
      if (reset && f >= 12 && (raceWarmReady() || f >= 900 || performance.now() - since > 12000)) { useLoading.setState({ sceneReady: true }); netReportLoaded(); clearInterval(id); }
    }, 60);
    return () => clearInterval(id);
  }, [active]);
}

function useController(): number {
  const phase = useLoading((s) => s.phase);
  const [blocks, setBlocks] = useState(0);
  useSceneWatch(phase === 'hold');
  useEffect(() => {
    if (phase === 'off') { shown.value = 0; return; }
    let raf = 0;
    let last = performance.now();
    let outAt = 0;
    const step = () => {
      const now = performance.now();
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const st = useLoading.getState();
      const age = now - st.t0;
      if (st.phase === 'in' && age >= FADE_IN_MS) {
        // the screen covers the lobby: mount the race behind it
        useLoading.setState({ phase: 'hold' });
        launchRace();
      }
      const net = useLobby.getState().backend === 'net';
      const goAt = net ? netGoAt() : null;
      // real progress: a short lead-in, then asset loads, the scene's compile and first frames, and (rooms) everyone loaded
      let target = Math.min(0.3, age / 5000);
      if (useUi.getState().screen === 'race') target = Math.max(target, 0.3 + 0.4 * assetFraction());
      if (st.sceneReady) target = Math.max(target, net ? 0.86 : 1);
      if (net && goAt !== null) {
        const toOut = goAt - OUT_BEFORE_GO_MS - Date.now();
        target = Math.max(target, st.sceneReady ? Math.min(1, 1 - toOut / 6000) : 0.8);
      }
      if (st.phase === 'hold' && age > 22000) target = 1; // safety: never stuck
      shown.value += (target - shown.value) * (1 - Math.exp(-dt * (goAt !== null ? 7 : 3.2)));
      if (target >= 1 && shown.value > 0.985) shown.value = 1;
      // a room race lands on the server's clock, not on the easing: confirm the last blocks at the hand-off moment
      if (net && goAt !== null && st.sceneReady && Date.now() >= goAt - OUT_BEFORE_GO_MS) shown.value = 1;
      const n = Math.floor(shown.value * LOADING_BLOCKS + 1e-6);
      setBlocks((b) => (b === n ? b : n));
      // hand off: fade into the start pods
      if (st.phase === 'hold' && shown.value >= 1 && st.sceneReady) {
        const goReady = !net || goAt === null ? true : Date.now() >= goAt - OUT_BEFORE_GO_MS;
        const longEnough = net || age >= MIN_SHOW_MS;
        if ((goReady && longEnough) || age > 22000) {
          useLoading.setState({ phase: 'out' });
          raceHold.on = false;
          outAt = now;
        }
      }
      if (useLoading.getState().phase === 'out') {
        if (!outAt) outAt = now;
        if (now - outAt >= FADE_OUT_MS) { endRaceLoading(); return; }
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  // the loop reads everything live; restart it only when the screen opens or closes
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase === 'off']);
  return blocks;
}

// ------------------------------------------------------------------ screen

function Racers() {
  const players = useLobby((s) => s.players);
  const youId = useLobby((s) => s.youId);
  const sceneReady = useLoading((s) => s.sceneReady);
  const net = useLobby((s) => s.backend === 'net');
  const [goKnown, setGoKnown] = useState(false);
  useEffect(() => {
    if (!net) return;
    const id = setInterval(() => setGoKnown(netGoAt() !== null), 150);
    return () => clearInterval(id);
  }, [net]);
  const list = [...players].sort((a, b) => a.slot - b.slot);
  return (
    <ul className="rl-racers">
      {list.map((p) => {
        // you: ready once your scene is built; everyone: once the server has heard from every racer (GO is set)
        const ok = p.bot || goKnown || (p.id === youId && sceneReady) || (!net && sceneReady);
        return (
          <li key={p.id} className={ok ? 'ok' : ''}>
            <span className="sw" style={{ background: bodyHex(p.loadout.bodyColor) ?? '#70c7ba' }} />
            <span className="nm">{p.name}{p.id === youId && <em>you</em>}</span>
            {ok ? <svg className="tick" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7.2" /><path d="M4.4 8.3 L7 10.8 L11.8 5.6" /></svg> : <span className="spin" />}
          </li>
        );
      })}
    </ul>
  );
}

function Tip() {
  const [i, setI] = useState(() => Math.floor(Math.random() * TIPS.length));
  useEffect(() => {
    const id = setInterval(() => setI((x) => (x + 1) % TIPS.length), 3200);
    return () => clearInterval(id);
  }, []);
  return <p key={i} className="rl-tip"><span className="eyebrow">Tip</span>{TIPS[i]}</p>;
}

/** Slim DAG progress: LOADING_BLOCKS small blocks filling left to right, each linked to the one before (and some to two back). */
function DagBar({ n }: { n: number }) {
  const W = 12, GAP = 5, H = 12;
  const total = LOADING_BLOCKS * (W + GAP) - GAP;
  const links = useMemo(() => {
    const out: [number, number][] = [];
    for (let i = 1; i < LOADING_BLOCKS; i++) {
      out.push([i - 1, i]);
      if (i > 1 && (i * 7) % 3 === 0) out.push([i - 2, i]);
    }
    return out;
  }, []);
  const cx = (i: number) => i * (W + GAP) + W / 2;
  return (
    <svg className="rl-dag" viewBox={`-2 -6 ${total + 4} ${H + 12}`} aria-hidden>
      {links.map(([a, b], k) => {
        const on = b < n;
        const arc = b - a === 2;
        return arc
          ? <path key={k} className={`strand ${on ? 'on' : ''}`} d={`M${cx(a)} ${H / 2 - 2} Q${(cx(a) + cx(b)) / 2} -5 ${cx(b)} ${H / 2 - 2}`} />
          : <line key={k} className={`strand ${on ? 'on' : ''}`} x1={cx(a) + W / 2} y1={H / 2} x2={cx(b) - W / 2} y2={H / 2} />;
      })}
      {Array.from({ length: LOADING_BLOCKS }, (_, i) => (
        <rect key={i} className={`blk ${i < n ? 'on' : ''} ${i === n - 1 ? 'new' : ''}`} x={i * (W + GAP)} y={0} width={W} height={H} rx={2.5} />
      ))}
    </svg>
  );
}

export function RaceLoading() {
  const phase = useLoading((s) => s.phase);
  const blocks = useController();
  const lobbyTrack = useLobby((s) => s.track);
  const b = trackBrand(lobbyTrack);
  // one painting per race (lobby/loading.ts alternates them)
  const art = ARTS[useLoading((s) => s.art) % ARTS.length]!;
  if (phase === 'off') return null;
  const done = blocks >= LOADING_BLOCKS;
  return (
    <div className={`race-loading ${phase} art-${art.layout}`} role="status" aria-live="polite" aria-label={`Loading ${b.name}`}>
      <div className="rl-art" aria-hidden>
        <ArtFrame art={art} />
      </div>
      <div className="rl-snow" aria-hidden />
      <div className="rl-shade" aria-hidden />
      <header className="rl-head">
        <span className="eyebrow">Kasseal · Seal Race</span>
        <h2>{b.name}</h2>
        <span className="rl-sub">{b.blurb}</span>
      </header>
      <div className="glass rl-chip rl-tip-chip"><Tip /></div>
      <div className="glass rl-chip rl-players">
        <span className="eyebrow">Racers</span>
        <Racers />
      </div>
      <div className="rl-progress">
        <DagBar n={blocks} />
        <span className="rl-count">{done ? 'Blocks confirmed' : 'Confirming blocks…'} <b>{blocks}</b> / {LOADING_BLOCKS}</span>
        <span className="rl-foot">{FLAGS.onChain ? 'Every race is on Kaspa · no prizes' : 'Practice race · no funds'}</span>
      </div>
    </div>
  );
}
