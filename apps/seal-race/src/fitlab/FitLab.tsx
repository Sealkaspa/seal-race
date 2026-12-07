/**
 * Fit Lab (dev only, /fitlab): the fitted cosmetics on both seal models, laid out as a fit-check sheet (rows: beanie, crown, scarf, chain, jacket; columns: standing front / 3/4 / back,
 * sliding front / side / 3/4). It uses the game's own attach code (render/seal/cosmetics.ts buildSockets +
 * attachItem). `?game=1` puts the items on the game's seal models (the uniform root scale) instead of the
 * reference models. Export sheet writes a PNG to apps/seal-race/.fitlab/.
 */
import { useEffect, useRef, useState } from 'react';
import { ACESFilmicToneMapping, AmbientLight, Box3, Color, Float32BufferAttribute, DirectionalLight, Group, HemisphereLight, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene, Vector3, WebGLRenderer } from 'three';
import type { BufferGeometry, MeshPhysicalMaterial, Texture } from 'three';
import { loadGltf } from '../render/assets';
import { loadSealAsset } from '../render/seal/rig';
import { loadSlideAsset } from '../render/seal/slide';
import { attachItem, buildSockets, fitOf, IDENTITY_FIT, itemFile, itemScene, REF_MODELS, toGameSpace } from '../render/seal/cosmetics';
import type { CosPose, Fit } from '../render/seal/cosmetics';

const ROWS: { id: string; name: string }[] = [
  { id: 'beanie', name: 'Kaspa Beanie' }, { id: 'crown', name: 'Ice Crown' }, { id: 'scarf', name: 'Racing Scarf' },
  { id: 'kaspa-chain', name: 'Gold Chain' }, { id: 'jacket', name: 'Puffer Jacket' },
  { id: 'fedora', name: 'Navy Fedora' }, { id: 'glasses', name: 'Round Glasses' },
  { id: 'goggles', name: 'Ski Goggles (down)' }, { id: 'goggles-up', name: 'Ski Goggles (up)' },
];
const COLS: { pose: 'stand' | 'slide'; name: string; dir: Vector3 }[] = [
  { pose: 'stand', name: 'Standing: front', dir: new Vector3(0, 0.12, 1) },
  { pose: 'stand', name: 'Standing: 3/4', dir: new Vector3(0.7, 0.15, 0.7) },
  { pose: 'stand', name: 'Standing: back', dir: new Vector3(0, 0.12, -1) },
  { pose: 'slide', name: 'Sliding: front', dir: new Vector3(0, 0.25, 1) },
  { pose: 'slide', name: 'Sliding: side', dir: new Vector3(1, 0.15, 0) },
  { pose: 'slide', name: 'Sliding: 3/4', dir: new Vector3(0.7, 0.3, 0.7) },
];
const CW = 230, CH = 230, LW = 190, TH = 46;
const W = LW + CW * COLS.length, H = TH + CH * ROWS.length;

// ---------------------------------------------------------------- poses

const POSE_ROWS: { pose: CosPose; name: string; file: string; base: 'stand' | 'slide'; dir: Vector3 }[] = [
  { pose: 'clap', name: 'Clap', file: 'seal-pose-clap-close', base: 'stand', dir: new Vector3(0.35, 0.12, 1) },
  { pose: 'wave', name: 'Wave', file: 'seal-pose-wave-close', base: 'stand', dir: new Vector3(0.35, 0.12, 1) },
  { pose: 'victory', name: 'Victory', file: 'seal-pose-victory-close', base: 'stand', dir: new Vector3(0.35, 0.12, 1) },
  { pose: 'throw', name: 'Slide2 (throw)', file: 'seal-pose-throw-slide-close', base: 'slide', dir: new Vector3(0.55, 0.35, 1) },
];
const POSE_ITEMS = [{ id: 'beanie', name: 'Kaspa Beanie' }, { id: 'crown', name: 'Ice Crown' }, { id: 'scarf', name: 'Racing Scarf' }, { id: 'kaspa-chain', name: 'Gold Chain' }, { id: 'fedora', name: 'Navy Fedora' }, { id: 'glasses', name: 'Round Glasses' }, { id: 'goggles', name: 'Goggles (down)' }, { id: 'goggles-up', name: 'Goggles (up)' }];

/** Every item on every pose model, as the game draws it: the pose file mapped onto the game seal (toGameSpace), its own sockets, items at identity. */
function PoseSheet() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState('loading');
  useEffect(() => {
    void (async () => {
      const stand = await loadSealAsset();
      const slide = await loadSlideAsset();
      if (!stand || !slide) return;
      const PW = LW + CW * POSE_ITEMS.length, PH = TH + CH * POSE_ROWS.length;
      const renderer = new WebGLRenderer({ canvas: canvas.current!, antialias: true, preserveDrawingBuffer: true });
      renderer.setSize(PW, PH, false);
      renderer.toneMapping = ACESFilmicToneMapping;
      renderer.setScissorTest(true);
      renderer.setClearColor('#1a2330');
      renderer.setScissor(0, 0, PW, PH); renderer.setViewport(0, 0, PW, PH); renderer.clear();
      const cam = new PerspectiveCamera(26, CW / CH, 0.05, 50);
      for (let row = 0; row < POSE_ROWS.length; row++) {
        const r = POSE_ROWS[row]!;
        const fit = fitOf(r.base === 'stand' ? stand.hero : slide.hero, r.base);
        const gltf = await loadGltf(r.file);
        let mesh: Mesh | null = null;
        gltf.scene.traverse((o) => { if (!mesh && (o as Mesh).isMesh) mesh = o as Mesh; });
        const m = mesh as unknown as Mesh;
        m.updateWorldMatrix(true, false);
        // as the game loads it (rig.ts loadRigid): float positions in model space, then mapped onto the game seal
        const src = m.geometry.getAttribute('position');
        const pos = new Float32Array(src.count * 3);
        const v = new Vector3();
        for (let i = 0; i < src.count; i++) { v.fromBufferAttribute(src, i).applyMatrix4(m.matrixWorld); v.toArray(pos, i * 3); }
        const g0 = m.geometry.clone();
        g0.setAttribute('position', new Float32BufferAttribute(pos, 3));
        g0.computeVertexNormals();
        const g = toGameSpace(g0, fit);
        for (let col = 0; col < POSE_ITEMS.length; col++) {
          const id = POSE_ITEMS[col]!.id;
          const scene = new Scene();
          scene.background = new Color('#4a5563');
          scene.add(new HemisphereLight('#f2fbff', '#3c4a56', 1.3), new AmbientLight('#ffffff', 0.35));
          const sun = new DirectionalLight('#ffffff', 2.3); sun.position.set(1.5, 3, 2.5); scene.add(sun);
          const holder = new Group();
          holder.add(new Mesh(g, m.material));
          const built = buildSockets(holder, r.pose, fit);
          const file = itemFile(id, r.pose);
          const item = file ? await itemScene(file) : null;
          if (item) attachItem(id, item, built);
          scene.add(holder);
          holder.updateMatrixWorld(true);
          const box = new Box3().setFromObject(holder, true);
          const center = box.getCenter(new Vector3()), size = box.getSize(new Vector3()).length();
          const x = LW + col * CW, y = PH - TH - (row + 1) * CH;
          renderer.setViewport(x, y, CW, CH); renderer.setScissor(x, y, CW, CH);
          cam.position.copy(center).addScaledVector(r.dir.clone().normalize(), size * 1.75);
          cam.lookAt(center);
          renderer.render(scene, cam);
        }
      }
      const c2 = document.createElement('canvas'); c2.width = PW; c2.height = PH;
      const g2 = c2.getContext('2d')!;
      g2.drawImage(canvas.current!, 0, 0);
      g2.fillStyle = '#111a24'; g2.fillRect(0, 0, PW, TH); g2.fillRect(0, 0, LW, PH);
      g2.fillStyle = '#e9f2f8'; g2.font = '15px system-ui';
      POSE_ITEMS.forEach((c, i) => g2.fillText(c.name, LW + i * CW + 12, 28));
      g2.font = 'bold 17px system-ui';
      POSE_ROWS.forEach((r, i) => g2.fillText(r.name, 12, TH + i * CH + CH / 2));
      (document.getElementById('fitlab-sheet') as HTMLImageElement).src = c2.toDataURL('image/png');
      setStatus('ready');
    })();
  }, []);
  const exportSheet = async (name: string) => {
    const img = document.getElementById('fitlab-sheet') as HTMLImageElement;
    await fetch(`/__fitlab/sheet?name=${encodeURIComponent(name)}`, { method: 'POST', body: img.src });
  };
  useEffect(() => { (window as unknown as { __fitlab: unknown }).__fitlab = { ready: () => status === 'ready', exportSheet }; });
  return (
    <div style={{ background: '#0b1f2e', color: '#e9fffb', minHeight: '100vh', font: '14px system-ui', padding: 12 }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 8 }}>
        <b>Fit Lab</b> · poses on the game seals · {status}
        <button onClick={() => void exportSheet('fitcheck-poses')}>Export sheet</button>
      </div>
      <canvas ref={canvas} style={{ display: 'none' }} />
      <img id="fitlab-sheet" alt="Pose fit check sheet" style={{ width: '100%', maxWidth: LW + CW * POSE_ITEMS.length }} />
    </div>
  );
}

export function FitLab() {
  if (new URLSearchParams(location.search).has('poses')) return <PoseSheet />;
  return <ItemSheet />;
}

function ItemSheet() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState('loading');
  const game = new URLSearchParams(location.search).has('game');

  useEffect(() => {
    let live = true;
    void (async () => {
      // the seal bodies: the reference models (scale 1), or the game's own (with the uniform root scale)
      const bodies: Record<'stand' | 'slide', { group: Group; fit: Fit }> = {} as never;
      for (const pose of ['stand', 'slide'] as const) {
        const group = new Group();
        let fit = IDENTITY_FIT;
        if (game) {
          const g: BufferGeometry | null = pose === 'stand' ? (await loadSealAsset())?.hero ?? null : (await loadSlideAsset())?.hero ?? null;
          const mat = pose === 'stand' ? (await loadSealAsset())!.material : (await loadSlideAsset())!.material;
          if (!g) continue;
          const c = g.clone();
          const rest = g.getAttribute('aSealRest');
          if (rest) c.setAttribute('position', rest);
          c.deleteAttribute('skinIndex'); c.deleteAttribute('skinWeight');
          c.computeVertexNormals(); c.computeBoundingBox(); c.computeBoundingSphere();
          group.add(new Mesh(c, new MeshStandardMaterial({ map: (mat as MeshPhysicalMaterial).map as Texture | null, roughness: 0.55 })));
          fit = fitOf(g, pose);
        } else {
          const ref = await loadGltf(REF_MODELS[pose]);
          // the reference model as delivered; its own socket nodes stay unused (cosmetics.json holds the same values)
          group.add(ref.scene.clone(true));
          group.children[0]!.traverse((o) => { if (o.name.startsWith('socket_')) o.visible = false; });
        }
        bodies[pose] = { group, fit };
      }
      if (!live) return;
      const renderer = new WebGLRenderer({ canvas: canvas.current!, antialias: true, preserveDrawingBuffer: true });
      renderer.setSize(W, H, false);
      renderer.toneMapping = ACESFilmicToneMapping;
      renderer.setScissorTest(true);
      renderer.setClearColor('#1a2330');
      renderer.setScissor(0, 0, W, H); renderer.setViewport(0, 0, W, H); renderer.clear();
      const cam = new PerspectiveCamera(26, CW / CH, 0.05, 50);
      for (let row = 0; row < ROWS.length; row++) {
        const id = ROWS[row]!.id;
        for (let col = 0; col < COLS.length; col++) {
          const c = COLS[col]!;
          const body = bodies[c.pose];
          if (!body) continue;
          const scene = new Scene();
          scene.background = new Color('#4a5563');
          scene.add(new HemisphereLight('#f2fbff', '#3c4a56', 1.3), new AmbientLight('#ffffff', 0.35));
          const sun = new DirectionalLight('#ffffff', 2.3); sun.position.set(1.5, 3, 2.5); scene.add(sun);
          const holder = new Group();
          holder.add(body.group.clone(true));
          const built = buildSockets(holder, c.pose, body.fit);
          const file = itemFile(id, c.pose);
          const item = file ? await itemScene(file) : null;
          if (item) attachItem(id, item, built);
          scene.add(holder);
          // frame the seal and its item together (so hats are not cut off)
          holder.updateMatrixWorld(true);
          const box = new Box3().setFromObject(holder, true);
          const center = box.getCenter(new Vector3()), size = box.getSize(new Vector3()).length();
          const x = LW + col * CW, y = H - TH - (row + 1) * CH;
          renderer.setViewport(x, y, CW, CH); renderer.setScissor(x, y, CW, CH);
          cam.position.copy(center).addScaledVector(c.dir.clone().normalize(), size * 1.75);
          cam.lookAt(center);
          renderer.render(scene, cam);
        }
      }
      // labels
      const ctx2 = document.createElement('canvas'); ctx2.width = W; ctx2.height = H;
      const g2 = ctx2.getContext('2d')!;
      g2.drawImage(canvas.current!, 0, 0);
      g2.fillStyle = '#111a24'; g2.fillRect(0, 0, W, TH); g2.fillRect(0, 0, LW, H);
      g2.fillStyle = '#e9f2f8'; g2.font = '15px system-ui';
      COLS.forEach((c, i) => g2.fillText(c.name, LW + i * CW + 12, 28));
      g2.font = 'bold 17px system-ui';
      ROWS.forEach((r, i) => g2.fillText(r.name, 12, TH + i * CH + CH / 2));
      const out = document.getElementById('fitlab-sheet') as HTMLImageElement;
      out.src = ctx2.toDataURL('image/png');
      setStatus('ready');
    })();
    return () => { live = false; };
  }, [game]);

  // the Shop grid's static icons: each item alone (standing-pose file), 3/4 view, transparent, 256 px
  const exportIcons = async () => {
    const SZ = 256;
    const r = new WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    r.setSize(SZ, SZ, false); r.toneMapping = ACESFilmicToneMapping; r.setClearColor(0x000000, 0);
    const cam = new PerspectiveCamera(24, 1, 0.01, 50);
    for (const { id } of ROWS) {
      const file = itemFile(id, 'stand');
      const item = file ? await itemScene(file) : null;
      if (!item) continue;
      const scene = new Scene();
      scene.add(new HemisphereLight('#f2fbff', '#3c4a56', 1.4), new AmbientLight('#ffffff', 0.4));
      const sun = new DirectionalLight('#ffffff', 2.4); sun.position.set(1.5, 3, 2.5); scene.add(sun);
      const obj = item.clone(true); scene.add(obj); obj.updateMatrixWorld(true);
      const box = new Box3().setFromObject(obj, true);
      const center = box.getCenter(new Vector3()), size = box.getSize(new Vector3()).length();
      cam.position.copy(center).addScaledVector(new Vector3(0.45, 0.3, 1).normalize(), size * 2.25);
      cam.lookAt(center);
      r.render(scene, cam);
      await fetch(`/__fitlab/icon?name=${id}`, { method: 'POST', body: r.domElement.toDataURL('image/webp', 0.9) });
    }
    r.dispose();
  };

  const exportSheet = async (name: string) => {
    const img = document.getElementById('fitlab-sheet') as HTMLImageElement;
    await fetch(`/__fitlab/sheet?name=${encodeURIComponent(name)}`, { method: 'POST', body: img.src });
  };
  useEffect(() => { (window as unknown as { __fitlab: unknown }).__fitlab = { ready: () => status === 'ready', exportSheet, exportIcons }; });

  return (
    <div style={{ background: '#0b1f2e', color: '#e9fffb', minHeight: '100vh', font: '14px system-ui', padding: 12 }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 8 }}>
        <b>Fit Lab</b> · {game ? 'game seal models (uniform root scale)' : 'reference seal models'} · {status}
        <button onClick={() => void exportSheet(game ? 'fitcheck-game' : 'fitcheck-reference')}>Export sheet</button>
        <a style={{ color: '#7ff0e0' }} href={game ? '/fitlab' : '/fitlab?game=1'}>{game ? 'Show reference models' : 'Show game models'}</a>
      </div>
      <canvas ref={canvas} width={W} height={H} style={{ display: 'none' }} />
      <img id="fitlab-sheet" alt="Fit check sheet" style={{ width: '100%', maxWidth: W }} />
    </div>
  );
}
