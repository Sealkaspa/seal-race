/**
 * Surfaces lab (dev review page, surfaces.html): the textured surfaces in one
 * small world under the real look (lighting rig + post chain): snow terrain
 * with a road, berms and a cliff (MAT.snowGround), a rock outcrop
 * (MAT.rockCliff), a frozen lake with seals on it (MAT.riverIce, planar
 * reflections on High) and an ice canyon with pillars (MAT.canyonIce).
 *   ?view=snow|ice|canyon|rock|far   start view
 *   ?view=f4|e4                      fluted wall test strips (render/walls) at the canyon-wall and main-downhill cameras
 *   ?flat=1                          the same strips without fluting (before / after)
 *   ?quality=low|medium|high|ultra   tier
 *   ?still=1                         no camera drift (for screenshots)
 */
import { StrictMode, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';
import {
  BackSide, CapsuleGeometry, Color, CylinderGeometry, IcosahedronGeometry, Mesh, MeshStandardMaterial, PlaneGeometry, ShaderMaterial, SphereGeometry, Vector3,
} from 'three';
import type { BufferGeometry } from 'three';
import { Float32BufferAttribute, BufferGeometry as BG } from 'three';
import { MAT, variant } from './render/look/materials';
import { fluteWall, FLUTE_CANYON, FLUTE_GLACIER } from './render/walls';
import { wallUniforms } from './render/look/surfaces';

// live tuning from the console: __walls.canyon.uPocketGain.value = 2
(window as unknown as { __walls: unknown }).__walls = {
  get canyon() { return wallUniforms(MAT.canyonIce); },
  get glacier() { return wallUniforms(MAT.glacier); },
  mat: MAT,
};
import { surfaceTextureStatus } from './render/look/surfaces/textures';
import { Lighting } from './render/look/Lighting';
import type { LookTrack } from './render/look/Lighting';
import { PostFX } from './render/look/PostFX';
import { useUi } from './store';
import { createSeal, useSealAsset } from './render/seal/rig';

const params = new URLSearchParams(location.search);
const STILL = params.get('still') === '1';
/** ?plain=1: plain untextured materials instead of the surfaces (fps baseline). */
const PLAIN = params.get('plain') === '1';
const plain = (c: string) => new MeshStandardMaterial({ color: c, roughness: 0.6 });
const M = PLAIN
  ? { snowGround: plain('#eef3fa'), riverIce: plain('#2a9fb8'), rockCliff: plain('#8a94a4'), canyonIce: plain('#9fdcf0') }
  : { snowGround: MAT.snowGround, riverIce: MAT.riverIce, rockCliff: MAT.rockCliff, canyonIce: MAT.canyonIce };

const FLAT = params.get('flat') === '1';
const F4X = 400;
const E4X = -400;
const SLOPE = 0.06;

type View = 'snow' | 'ice' | 'canyon' | 'rock' | 'rockback' | 'far' | 'f4' | 'e4';
const VIEWS: Record<View, { pos: [number, number, number]; target: [number, number, number]; track: LookTrack }> = {
  snow: { pos: [1.5, 3.2, 26], target: [0, 0.6, 4], track: 'glacier' },
  ice: { pos: [-22, 3.6, 26], target: [-42, -0.5, 4], track: 'glacier' },
  canyon: { pos: [0, 3.0, -86], target: [0, 4, -125], track: 'canyon' },
  rock: { pos: [44, 9, -86], target: [64, 2, -36], track: 'glacier' },
  rockback: { pos: [30, 8, 10], target: [62, 4, -28], track: 'glacier' },
  far: { pos: [10, 34, 90], target: [0, 0, -20], track: 'glacier' },
  // wall strips: straight track down -z from (x, 0, 0), sloping 6 %
  f4: { pos: [F4X, 3.4, -8], target: [F4X, 1.6, -60], track: 'canyon' },
  e4: { pos: [E4X + 1.5, 3.6, -6], target: [E4X - 2.2, -1.4, -60], track: 'glacier' },
};


interface SP { lat: number; h: number; c: Color }
/** Same grid layout as trackGeometry.extrude, on a straight sloping track down -z from (x0, 0, 0). */
function strip(x0: number, s0: number, s1: number, ds: number, prof: (s: number) => SP[]): BG {
  const rows = Math.ceil((s1 - s0) / ds) + 1;
  const cols = prof(s0).length;
  const pos: number[] = [], col: number[] = [], uv: number[] = [], idx: number[] = [];
  for (let r = 0; r < rows; r++) {
    const s = Math.min(s1, s0 + r * ds);
    for (const p of prof(s)) {
      pos.push(x0 + p.lat, p.h - s * SLOPE, -s);
      col.push(p.c.r, p.c.g, p.c.b);
      uv.push(p.lat / 4, s / 4);
    }
  }
  for (let r = 0; r < rows - 1; r++) for (let c = 0; c < cols - 1; c++) {
    const a = r * cols + c, b = a + 1, d = a + cols, e = d + 1;
    idx.push(a, b, d, b, e, d);
  }
  const g = new BG();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new Float32BufferAttribute(col, 3));
  g.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

const CC = (h: string) => new Color(h).convertSRGBToLinear();
const SNOWC = CC('#ffffff'), BANKC = CC('#f7fafe'), SHOULDERC = CC('#e9f1f9');
/** The snow strip (road, berms, shoulders) between two walls at +-(w + e). */
function roadStrip(x0: number, w: number, e: number, len: number): BG {
  return strip(x0, -10, len, 1, (s) => {
    const lump = (k: number) => Math.sin(s * 0.37 + k) * 0.1 + Math.sin(s * 1.13 + k) * 0.05;
    const side = (sg: number): SP[] => [
      { lat: sg * (w + 0.35), h: 0.3, c: BANKC }, { lat: sg * (w + 1.1), h: 1 + lump(sg), c: SNOWC },
      { lat: sg * (w + 2.2), h: 0.1, c: BANKC }, { lat: sg * (w + e), h: 0, c: SHOULDERC }, { lat: sg * (w + e + 60), h: 0, c: SHOULDERC },
    ];
    return [...side(-1).reverse(), { lat: -w, h: 0, c: SNOWC }, { lat: 0, h: 0, c: SNOWC }, { lat: w, h: 0, c: SNOWC }, ...side(1)];
  });
}

// canyon wall colours as the track builds them (CanyonEnv wallColour)
const ICE_FOOT = CC('#265f84'), ICE_BODY = CC('#4f9ec2'), ICE_HI = CC('#74bcd6'), ICE_BAND = CC('#1a3d58'), ICE_TOP = CC('#c9e6f2'), ICE_SNOW = CC('#f2f8fc');
function wallColour(h: number, H: number, seed: number): Color {
  const t = h / H;
  const c = t < 0.12 ? ICE_FOOT.clone().lerp(ICE_BODY, t / 0.12) : t < 0.8 ? ICE_BODY.clone().lerp(ICE_HI, Math.sin(t * 9 + seed) * 0.5 + 0.5) : ICE_HI.clone().lerp(ICE_TOP, (t - 0.8) / 0.2);
  const b1 = Math.exp(-(((t - 0.36 - Math.sin(seed) * 0.02) / 0.045) ** 2));
  const b2 = Math.exp(-(((t - 0.62 - Math.cos(seed) * 0.02) / 0.03) ** 2));
  return c.lerp(ICE_BAND, Math.min(0.85, b1 * 0.85 + b2 * 0.7));
}
/** One canyon wall side: foot, 12-step face with lean and bulge, rim, plateau; as CanyonEnv's wallFace + terrainProfile. */
function canyonWall(x0: number, sg: number, w: number, e: number, len: number, s0: number): BG {
  const H = 32;
  return strip(x0, s0, s0 + len, 1, (s) => {
    const pts: SP[] = [{ lat: e - 0.3, h: -0.35, c: SHOULDERC }];
    for (let i = 0; i <= 11; i++) {
      const h = -0.35 + ((H + 0.35) * i) / 11;
      const lean = 0.6 + Math.sin((i / 11) * Math.PI) * 1.6 + (i / 11) * 1.2;
      // the old columns (FLAT); with fluting only the slow bulge stays
      const big = Math.sin(s * 0.29 + sg * 1.7 + h * 0.05) * 1.1;
      const col = (FLAT ? big + Math.sin(s * 0.71 + h * 0.21) * 0.45 + Math.sin(s * 1.9 + h * 0.6) * 0.15 : big * 0.6) * (i === 0 ? 0.2 : 1);
      pts.push({ lat: e + lean + Math.max(-0.4, col), h, c: wallColour(h, H, sg * 3.1) });
    }
    pts.push({ lat: e + 3.6, h: H + 2.2, c: ICE_TOP }, { lat: e + 9, h: H + 3.5, c: ICE_SNOW }, { lat: e + 30, h: H + 6, c: ICE_SNOW });
    const out = pts.map((p) => ({ ...p, lat: sg * (w + p.lat) }));
    return sg < 0 ? out.reverse() : out;
  });
}
// glacier icewall (Track.tsx sideProfile 'icewall' points 5..8, nudged out with the old fluting when FLAT)
const WALL_LOW = CC('#9fd4ea'), WALL_GLOW = CC('#bfeaf6'), WALL_TOP = CC('#eef8fc');
function glacierWall(x0: number, sg: number, w: number, e: number, len: number): BG {
  return strip(x0, -10, len, 0.75, (s) => {
    const col = FLAT ? 0.35 + Math.sin(s * 0.47) * 0.22 + Math.sin(s * 1.3) * 0.1 : 0;
    const pts: SP[] = [{ lat: e + 0.3, h: 0.6, c: WALL_LOW }, { lat: e + 1.2 - col, h: 10, c: WALL_GLOW }, { lat: e + 2.8 - col, h: 19, c: WALL_TOP }, { lat: e + 7 - col, h: 21, c: WALL_TOP }];
    const out = pts.map((p) => ({ ...p, lat: sg * (w + p.lat) }));
    return sg < 0 ? out.reverse() : out;
  });
}

function WallStrips() {
  const parts = useMemo(() => {
    const snow = variant(MAT.snow, { vertexColors: true, side: 'double' });
    const can = variant(MAT.canyonIce, { vertexColors: true, side: 'double' });
    const gla = variant(MAT.glacier, { vertexColors: true, side: 'double' });
    const over = JSON.parse(params.get('flute') ?? '{}') as typeof FLUTE_CANYON;
    const fl = (g: BG, o: typeof FLUTE_CANYON, seed: number) => (FLAT ? g : fluteWall(g, { ...o, ...over, seed }));
    const out: { g: BG; m: typeof snow }[] = [];
    // the canyon walls: 5-lane road (half width 7), 2 m shoulder; walls in 30 m chunks like the track
    out.push({ g: roadStrip(F4X, 7, 4.4, 260), m: snow });
    for (let a = -10; a < 260; a += 30) {
      out.push({ g: fl(canyonWall(F4X, -1, 7, 4.4, 30, a), FLUTE_CANYON, 1), m: can });
      out.push({ g: fl(canyonWall(F4X, 1, 7, 4.4, 30, a), FLUTE_CANYON, 2), m: can });
    }
    // the main downhill: ice wall on the left only
    out.push({ g: roadStrip(E4X, 7, 4.2, 300), m: snow });
    out.push({ g: fl(glacierWall(E4X, -1, 7, 4.2, 300), FLUTE_GLACIER, 1), m: gla });
    return out;
  }, []);
  return <group>{parts.map((p, i) => <mesh key={i} geometry={p.g} material={p.m} castShadow receiveShadow />)}</group>;
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const n2 = (x: number, z: number) => Math.sin(x * 0.021 + 1.3) * Math.cos(z * 0.017) * 2.4 + Math.sin((x - z) * 0.047) * 0.7 + Math.sin(x * 0.11 + z * 0.07) * 0.25;

/** Terrain: rolling snow, a flat road with berms along z, a lake hollow on the left, a cliff on the right. */
function groundH(x: number, z: number): number {
  let h = n2(x, z);
  const ax = Math.abs(x);
  const road = 1 - smooth(9, 13, ax);
  h = h * (1 - road);
  // berms either side of the 5-lane road
  h += Math.exp(-((ax - 8.6) ** 2) / 1.2) * 1.0;
  // lake hollow
  const lake = smooth(4, 0, Math.max(Math.abs(x + 45) - 22, Math.abs(z) - 45));
  h = h * (1 - lake) + -2.4 * lake;
  // ledge and cliff down to the valley
  h -= smooth(26, 30, x) * 24;
  return h;
}

function terrainGeometry(): BufferGeometry {
  const g = new PlaneGeometry(260, 300, 260, 300).rotateX(-Math.PI / 2);
  const p = g.attributes.position!;
  for (let i = 0; i < p.count; i++) p.setY(i, groundH(p.getX(i), p.getZ(i)));
  g.computeVertexNormals();
  return g;
}

function noisy(g: BufferGeometry, amt: number, freq: number, flatTop?: number): BufferGeometry {
  const p = g.attributes.position!;
  const v = new Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const r = Math.hypot(v.x, v.z) || 1;
    const k = 1 + amt * (Math.sin(v.y * freq + Math.atan2(v.z, v.x) * 5) * 0.5 + Math.sin(v.y * freq * 2.3 + v.x) * 0.25 + Math.cos(Math.atan2(v.z, v.x) * 9 + v.y * 0.3) * 0.25);
    v.x = (v.x / r) * r * k;
    v.z = (v.z / r) * r * k;
    if (flatTop !== undefined && v.y > flatTop) v.y = flatTop + (v.y - flatTop) * 0.15;
    p.setXYZ(i, v.x, v.y, v.z);
  }
  g.computeVertexNormals();
  return g;
}

function Sky({ track }: { track: LookTrack }) {
  const mat = useMemo(() => new ShaderMaterial({
    side: BackSide, depthWrite: false, fog: false,
    uniforms: { uTop: { value: new Color(track === 'canyon' ? '#2c6f93' : '#5f97d8') }, uHor: { value: new Color(track === 'canyon' ? '#bfeef4' : '#f3dfcf') } },
    vertexShader: 'varying vec3 vP; void main(){ vP = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
    fragmentShader: 'uniform vec3 uTop; uniform vec3 uHor; varying vec3 vP; void main(){ float t = pow(clamp(vP.y,0.0,1.0),0.55); gl_FragColor = vec4(mix(uHor,uTop,t)*1.15,1.0); }',
  }), [track]);
  return <mesh material={mat} geometry={useMemo(() => new SphereGeometry(1500, 32, 16), [])} renderOrder={-10} />;
}

function World() {
  const terrain = useMemo(() => terrainGeometry(), []);
  const lake = useMemo(() => new PlaneGeometry(48, 92, 1, 1).rotateX(-Math.PI / 2), []);
  const outcrop = useMemo(() => {
    const g = noisy(new IcosahedronGeometry(1, 6), 0.0, 1);
    const p = g.attributes.position!;
    const v = new Vector3();
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i);
      const k = 1 + 0.18 * Math.sin(v.x * 5 + v.y * 3) * Math.cos(v.z * 4) + 0.08 * Math.sin(v.y * 13 + v.x * 7);
      v.multiplyScalar(k);
      v.y = v.y > 0.55 ? 0.55 + (v.y - 0.55) * 0.12 : v.y;
      p.setXYZ(i, v.x * 18, v.y * 22, v.z * 14);
    }
    g.computeVertexNormals();
    return g;
  }, []);
  const pillars = useMemo(() => {
    const out: { g: BufferGeometry; pos: [number, number, number] }[] = [];
    const spots: [number, number, number][] = [[-15, -112, 6], [15, -118, 7], [-17, -135, 8], [16, -140, 6.5], [-9, -160, 5], [11, -165, 7.5], [-5, -128, 2.2], [6, -150, 2.6]];
    for (const [x, z, r] of spots) {
      out.push({ g: noisy(new CylinderGeometry(r * 0.85, r, 34, 64, 60), 0.12, 0.35), pos: [x, 15, z] });
    }
    return out;
  }, []);
  const canyonFloor = useMemo(() => new PlaneGeometry(60, 120, 1, 1).rotateX(-Math.PI / 2), []);
  const asset = useSealAsset();
  const seals = useMemo(() => {
    const spots: [number, number, number, number][] = [[-40, -0.55, 12, 0.4], [-44, -0.55, 6, -0.9], [-36, -0.55, 2, 2.2], [1, 0.02, 12, 0], [-2.5, 0.02, 8, 0.1]];
    return spots.map(([x, y, z, yaw]) => {
      if (asset) {
        const s = createSeal(asset);
        s.group.position.set(x, y + 0.02, z);
        s.group.rotation.y = yaw;
        s.group.traverse((o) => { o.castShadow = true; });
        return s.group;
      }
      const m = new Mesh(new CapsuleGeometry(0.35, 0.9, 8, 16).rotateX(Math.PI / 2), MAT.sealTeal);
      m.position.set(x, y + 0.35, z);
      m.rotation.y = yaw;
      m.castShadow = true;
      return m;
    });
  }, [asset]);
  return (
    <group>
      <mesh geometry={terrain} material={M.snowGround} receiveShadow />
      <mesh geometry={lake} material={M.riverIce} position={[-45, -0.6, 0]} />
      <mesh geometry={outcrop} material={M.rockCliff} position={[64, -18, -34]} castShadow receiveShadow />
      <mesh geometry={canyonFloor} material={M.riverIce} position={[0, 0.02, -140]} />
      {pillars.map((p, i) => <mesh key={i} geometry={p.g} material={M.canyonIce} position={p.pos} castShadow receiveShadow />)}
      {seals.map((o, i) => <primitive key={i} object={o} />)}
      <WallStrips />
    </group>
  );
}

function Rig({ view }: { view: View }) {
  const camera = useThree((s) => s.camera);
  const controls = useRef<{ target: Vector3; update(): void } | null>(null);
  useEffect(() => {
    const v = VIEWS[view];
    camera.position.set(...v.pos);
    controls.current?.target.set(...v.target);
    controls.current?.update();
  }, [view, camera]);
  useFrame((_, dt) => {
    if (STILL || !controls.current) return;
    // a slow drift so the glitter and reflections show their motion
    camera.position.x += Math.sin(performance.now() * 0.00025) * dt * 0.6;
    controls.current.update();
  });
  return <OrbitControls ref={controls as never} makeDefault enableDamping={false} />;
}

function Fps({ onFps }: { onFps: (f: number) => void }) {
  const acc = useRef({ t: 0, n: 0 });
  useFrame((_, dt) => {
    acc.current.t += dt;
    acc.current.n++;
    if (acc.current.t > 1) {
      onFps(acc.current.n / acc.current.t);
      acc.current = { t: 0, n: 0 };
    }
  });
  return null;
}

function App() {
  const [view, setView] = useState<View>((params.get('view') as View) ?? 'snow');
  const quality = useUi((s) => s.quality);
  const [fps, setFps] = useState(0);
  const [tex, setTex] = useState(surfaceTextureStatus());
  useEffect(() => {
    const id = setInterval(() => setTex(surfaceTextureStatus()), 500);
    return () => clearInterval(id);
  }, []);
  const track = VIEWS[view].track;
  useEffect(() => {
    (window as unknown as { __surf: unknown }).__surf = { fps, view, quality, tex };
  }, [fps, view, quality, tex]);
  return (
    <>
      <div className="bar">
        {(Object.keys(VIEWS) as View[]).map((v) => (
          <button key={v} className={v === view ? 'on' : ''} onClick={() => setView(v)}>{v}</button>
        ))}
        <button className={quality === 'high' ? 'on' : ''} onClick={() => useUi.setState({ quality: 'high' })}>High</button>
        <button className={quality === 'medium' ? 'on' : ''} onClick={() => useUi.setState({ quality: 'medium' })}>Medium</button>
        <button className={quality === 'low' ? 'on' : ''} onClick={() => useUi.setState({ quality: 'low' })}>Low</button>
      </div>
      <div className="stat">{fps.toFixed(0)} fps · textures {tex.loaded}/{tex.total}{tex.failed ? ` (${tex.failed} failed)` : ''}</div>
      <Canvas shadows camera={{ fov: 55, near: 0.1, far: 3000 }} gl={{ antialias: false, powerPreference: 'high-performance' }}>
        <Sky track={track} />
        <Lighting track={track} />
        <PostFX track={track} />
        <World />
        <Rig view={view} />
        <Fps onFps={setFps} />
      </Canvas>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
