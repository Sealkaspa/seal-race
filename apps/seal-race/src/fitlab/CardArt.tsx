/**
 * Share card art (dev only, /cardart.html): the 2-D pieces the game server composes its share cards from
 * (apps/seal-race-server/src/share/cards.ts). All from one fixed camera, so they stack:
 *   seal-<skin>.png   the standing seal in each skin, nothing worn (transparent)
 *   item-<id>.png     each wearable alone, as worn on that seal: the seal draws into the depth buffer only,
 *                     so the parts of the item behind the body stay hidden (transparent elsewhere)
 * The items are put on with the game's own attach code (wearOnSeal); nothing is refitted here.
 * Export writes them to apps/seal-race-server/assets/og/seal/ (the /__fitlab/card dev endpoint).
 */
import { useEffect, useRef, useState } from 'react';
import { ACESFilmicToneMapping, DirectionalLight, Group, HemisphereLight, PerspectiveCamera, Scene, SRGBColorSpace, WebGLRenderer } from 'three';
import type { Material, Mesh, Object3D } from 'three';
import { BODY_COLOR_HEX, LOADOUT_OPTIONS, SHOP_ITEMS } from '@kasseal/seal-race-net';
import { createSeal, loadSealAsset, requestSealClose, SEAL_HEIGHT } from '../render/seal/rig';
import type { SealInstance } from '../render/seal/rig';
import { preloadItems, wearOnSeal } from '../render/seal/cosmetics';
import type { WearValues } from '../render/seal/cosmetics';
import { bodyHex } from '../lobby/types';

/** Output size (px, square). The cards draw it at about 540 px. */
const SZ = 720;
/** The seal turned a little toward the card's text (left). */
const YAW = -0.42;

/** Every skin a loadout can hold (the free colours and the shop's). */
const SKINS = [...LOADOUT_OPTIONS.bodyColor, ...SHOP_ITEMS.filter((i) => i.field === 'bodyColor').map((i) => i.value)];
/** Every wearable layer: the loadout value, the slot, and `down` for the goggles over the eyes. */
const LAYERS: { name: string; wear: WearValues; down: boolean }[] = [
  { name: 'beanie', wear: { head: 'beanie' }, down: false },
  { name: 'crown', wear: { head: 'crown' }, down: false },
  { name: 'fedora', wear: { head: 'fedora' }, down: false },
  { name: 'scarf', wear: { neck: 'scarf' }, down: false },
  { name: 'kaspa-chain', wear: { neck: 'kaspa-chain' }, down: false },
  { name: 'glasses', wear: { face: 'glasses' }, down: false },
  { name: 'goggles', wear: { face: 'goggles' }, down: true },
  { name: 'goggles-up', wear: { face: 'goggles' }, down: false },
  { name: 'jacket', wear: { body: 'jacket' }, down: false },
];

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

function meshesOf(root: Object3D): Mesh[] {
  const out: Mesh[] = [];
  root.traverse((o) => { if ((o as Mesh).isMesh) out.push(o as Mesh); });
  return out;
}

/** Drawn: it and every parent up to `root` visible. */
function shown(o: Object3D, root: Object3D): boolean {
  for (let x: Object3D | null = o; x && x !== root; x = x.parent) if (!x.visible) return false;
  return true;
}

async function makeStage(): Promise<{ r: WebGLRenderer; scene: Scene; cam: PerspectiveCamera; seal: SealInstance; body: Set<Mesh> } | null> {
  const asset = await loadSealAsset();
  if (!asset) return null;
  await requestSealClose();
  const r = new WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  r.setPixelRatio(1);
  r.setSize(SZ, SZ, false);
  r.toneMapping = ACESFilmicToneMapping;
  r.toneMappingExposure = 1.1;
  r.outputColorSpace = SRGBColorSpace;
  r.setClearColor(0x000000, 0);
  // the Shop stage's lights (ShopPreview)
  const scene = new Scene();
  scene.add(new HemisphereLight('#fff1e6', '#5a4a8a', 1.15));
  const key = new DirectionalLight('#fff4ea', 2.3); key.position.set(2.5, 4, 3); scene.add(key);
  const rim = new DirectionalLight('#9ff7ea', 1.2); rim.position.set(-3, 2, -2.5); scene.add(rim);
  const seal = createSeal(asset);
  seal.setClose(true);
  seal.updatePose(0);
  const turn = new Group();
  turn.rotation.y = YAW;
  turn.add(seal.group);
  scene.add(turn);
  // fixed framing with head room for the crown
  const cam = new PerspectiveCamera(12.5, 1, 0.1, 50);
  cam.position.set(0, SEAL_HEIGHT * 0.95, 7.4);
  cam.lookAt(0, SEAL_HEIGHT * 0.6, 0);
  const body = new Set(meshesOf(seal.group));
  return { r, scene, cam, seal, body };
}

/** Wear `v` and wait until its meshes are on the seal (items load on first use). */
async function wear(seal: SealInstance, body: Set<Mesh>, v: WearValues, down: boolean): Promise<void> {
  preloadItems(v);
  for (let i = 0; i < 240; i++) {
    wearOnSeal(seal, v, false, down);
    seal.updatePose(0);
    const extra = meshesOf(seal.group).filter((m) => !body.has(m) && shown(m, seal.group));
    const want = Object.values(v).filter(Boolean).length;
    if (want === 0 ? extra.length === 0 : extra.length > 0) { await nextFrame(); wearOnSeal(seal, v, false, down); return; }
    await nextFrame();
  }
  throw new Error(`items did not load: ${JSON.stringify(v)}`);
}

async function post(name: string, dataUrl: string): Promise<void> {
  await fetch(`/__fitlab/card?name=${encodeURIComponent(name)}`, { method: 'POST', body: dataUrl });
}

export function CardArt() {
  const [status, setStatus] = useState('ready');
  const [shots, setShots] = useState<{ name: string; url: string }[]>([]);
  const busy = useRef(false);

  const exportCardArt = async (): Promise<string[]> => {
    if (busy.current) return [];
    busy.current = true;
    setStatus('rendering');
    const st = await makeStage();
    if (!st) { setStatus('no seal asset'); busy.current = false; return []; }
    const { r, scene, cam, seal, body } = st;
    const done: { name: string; url: string }[] = [];
    // bases: each skin, nothing worn
    await wear(seal, body, {}, false);
    for (const skin of SKINS) {
      const hex = bodyHex(skin) ?? BODY_COLOR_HEX[skin] ?? null;
      seal.setTint(skin === 'teal' ? null : hex);
      await nextFrame();
      r.render(scene, cam);
      const url = r.domElement.toDataURL('image/png');
      await post(`seal-${skin}`, url);
      done.push({ name: `seal-${skin}`, url });
    }
    // item layers: the body only fills the depth buffer (drawn first), so it hides what it covers
    seal.setTint(null);
    const saved = new Map<Material, boolean>();
    for (const m of body) {
      m.renderOrder = -1;
      for (const mat of Array.isArray(m.material) ? m.material : [m.material]) { saved.set(mat, mat.colorWrite); mat.colorWrite = false; }
    }
    for (const l of LAYERS) {
      await wear(seal, body, l.wear, l.down);
      await nextFrame();
      r.render(scene, cam);
      const url = r.domElement.toDataURL('image/png');
      await post(`item-${l.name}`, url);
      done.push({ name: `item-${l.name}`, url });
      await wear(seal, body, {}, false);
    }
    for (const [mat, cw] of saved) mat.colorWrite = cw;
    r.dispose();
    setShots(done);
    setStatus(`exported ${done.length}`);
    busy.current = false;
    return done.map((d) => d.name);
  };

  useEffect(() => { (window as unknown as { __cardart: unknown }).__cardart = { exportCardArt }; });

  return (
    <div style={{ background: '#0b1f2e', color: '#e9fffb', minHeight: '100vh', font: '14px system-ui', padding: 12 }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 8 }}>
        <b>Share card art</b> · {status}
        <button onClick={() => void exportCardArt()}>Export card art</button>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {shots.map((s) => (
          <figure key={s.name} style={{ margin: 0, background: 'repeating-conic-gradient(#2a3a4a 0 25%, #1f2d3b 0 50%) 0 0 / 20px 20px' }}>
            <img src={s.url} alt={s.name} width={200} height={200} />
            <figcaption style={{ textAlign: 'center' }}>{s.name}</figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}
