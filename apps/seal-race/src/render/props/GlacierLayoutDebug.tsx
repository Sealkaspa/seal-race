/**
 * Dev-only debug view of the Glacier Run landmark layout (glacierLayout.ts), mounted by Scene.tsx when the URL has
 * `?layoutDebug=...` in a dev build:
 *  - every placement as a coloured box (arches as two pillars and the crown), the orca's arc as a tube with its
 *    launch / land points, the boost pickups as small gold cubes, and a legend with the counts and the clearance
 *    check's result (layoutViolations);
 *  - `layoutDebug=map`: a top-down camera over the course (or `&mapS=<s>&mapR=<m>`: over one stretch), with the
 *    road drawn as a dark ribbon and the lane corridor as a lighter one, so it reads without the terrain;
 *  - `&layoutView=<s>[,<lat>]`: parks the chase camera at track distance s (same as window.__sealView).
 * Nothing here touches the sim or the race.
 */
import { useEffect, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import {
  BoxGeometry, BufferGeometry, CatmullRomCurve3, Color, DoubleSide, Float32BufferAttribute, Group, InstancedMesh, Matrix4, Mesh,
  MeshBasicMaterial, Quaternion, SphereGeometry, TubeGeometry, Vector3,
} from 'three';
import type { PerspectiveCamera } from 'three';
import { frameShared } from '../shared';
import type { TrackPath } from '../trackPath';
import { boostPickups, glacierLayout, orcaArcAt, roadHalf } from './glacierLayout';
import type { GlacierPropKind } from './glacierLayout';
import { layoutViolations, placementBoxes } from './glacierLayoutCheck';

const COLORS: Record<GlacierPropKind, string> = {
  finishArch: '#ff3b3b',
  straightArches: '#ff8a3b',
  grandstands: '#b04bff',
  crystals: '#3bd6ff',
  sealStatues: '#ffffff',
  signposts: '#3bff6e',
  chevrons: '#ffe03b',
  fishBarrels: '#ff4fb8',
  lighthouse: '#ffb000',
  orca: '#1b1bff',
  orcaPool: '#00a0ff',
  puffins: '#ff2020',
  waterfall: '#7fe0ff',
};

const MAP_BG = new Color('#e8edf2');
const params = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();

export function GlacierLayoutDebug({ path }: { path: TrackPath }) {
  const camera = useThree((s) => s.camera) as PerspectiveCamera;
  const scene = useThree((s) => s.scene);
  const mode = params.get('layoutDebug');
  const map = mode === 'map';

  const built = useMemo(() => {
    const layout = glacierLayout(path);
    const g = new Group();
    g.name = 'glacier-layout-debug';
    const unit = new BoxGeometry(1, 1, 1);
    unit.translate(0, 0.5, 0);
    const mats: Matrix4[] = [];
    const cols: Color[] = [];
    const q = new Quaternion(), up = new Vector3(0, 1, 0);
    const counts: string[] = [];
    for (const kind of Object.keys(layout) as GlacierPropKind[]) {
      counts.push(`<span style="color:${COLORS[kind]}">■</span> ${kind}: ${layout[kind].length}`);
      if (kind === 'orca' || kind === 'orcaPool') continue;
      for (const p of layout[kind]) {
        for (const b of placementBoxes(kind, p)) {
          q.setFromAxisAngle(up, b.rotY);
          mats.push(new Matrix4().compose(new Vector3(b.c[0], b.y0, b.c[2]), q, new Vector3(b.hx * 2, b.y1 - b.y0, b.hz * 2)));
          cols.push(new Color(COLORS[kind]));
        }
      }
    }
    // boost pickups (where the sim puts the fish)
    for (const f of boostPickups(path)) {
      const i = Math.round((f.s - path.s0) / path.step);
      const p = new Vector3(path.pos[i * 3]!, path.pos[i * 3 + 1]!, path.pos[i * 3 + 2]!).add(new Vector3(path.right[i * 3]!, path.right[i * 3 + 1]!, path.right[i * 3 + 2]!).multiplyScalar(f.lat));
      mats.push(new Matrix4().compose(p, new Quaternion(), new Vector3(0.6, 0.6, 0.6)));
      cols.push(new Color('#ffd700'));
    }
    const mat = new MeshBasicMaterial({ fog: false, transparent: true, opacity: 0.75, depthWrite: false, toneMapped: false });
    const im = new InstancedMesh(unit, mat, mats.length);
    mats.forEach((m, i) => { im.setMatrixAt(i, m); im.setColorAt(i, cols[i]!); });
    im.frustumCulled = false;
    im.renderOrder = 20;
    g.add(im);
    const wire = new InstancedMesh(unit, new MeshBasicMaterial({ fog: false, wireframe: true, toneMapped: false, color: '#000000' }), mats.length);
    mats.forEach((m, i) => wire.setMatrixAt(i, m));
    wire.frustumCulled = false;
    g.add(wire);
    // the orca's arc
    for (const o of layout.orca) {
      const pts: Vector3[] = [];
      for (let i = 0; i <= 40; i++) pts.push(new Vector3(...orcaArcAt(o, i / 40)));
      const tube = new Mesh(new TubeGeometry(new CatmullRomCurve3(pts), 80, map ? 1.2 : 0.25, 8), new MeshBasicMaterial({ fog: false, color: COLORS.orca, toneMapped: false }));
      g.add(tube);
      for (const [p, c] of [[o.launch, '#00ff00'], [o.land, '#ff0000'], [o.apex, '#ffffff']] as const) {
        const s = new Mesh(new SphereGeometry(map ? 2 : 0.6, 12, 8), new MeshBasicMaterial({ fog: false, color: c, toneMapped: false }));
        s.position.set(p[0], p[1], p[2]);
        g.add(s);
      }
      // the trigger point on the road
      const i = Math.round((o.triggerS - path.s0) / path.step);
      const t = new Mesh(new BoxGeometry(path.data.roadHalfWidth * 2, 0.3, 0.6), new MeshBasicMaterial({ fog: false, color: COLORS.orca, toneMapped: false }));
      t.position.set(path.pos[i * 3]!, path.pos[i * 3 + 1]! + 0.2, path.pos[i * 3 + 2]!);
      t.lookAt(t.position.clone().add(new Vector3(path.tan[i * 3]!, 0, path.tan[i * 3 + 2]!)));
      g.add(t);
    }
    for (const p of layout.orcaPool) {
      const s = new Mesh(new SphereGeometry(p.radius, 16, 4), new MeshBasicMaterial({ fog: false, color: COLORS.orcaPool, toneMapped: false }));
      s.scale.y = 0.05;
      s.position.set(...p.pos);
      g.add(s);
    }
    // map: the road (dark) and the lane corridor (lighter) as flat ribbons
    if (map) {
      const ribbon = (half: (s: number) => number, color: string, lift: number) => {
        const pos: number[] = [];
        const idx: number[] = [];
        let k = 0;
        for (let i = 0; i < path.n; i += 2) {
          const s = path.s0 + i * path.step;
          const w = half(s);
          for (const side of [-1, 1]) pos.push(path.pos[i * 3]! + path.right[i * 3]! * w * side, path.pos[i * 3 + 1]! + lift, path.pos[i * 3 + 2]! + path.right[i * 3 + 2]! * w * side);
          if (k) idx.push(2 * k - 2, 2 * k - 1, 2 * k, 2 * k - 1, 2 * k + 1, 2 * k);
          k++;
        }
        const geo = new BufferGeometry();
        geo.setAttribute('position', new Float32BufferAttribute(pos, 3));
        geo.setIndex(idx);
        return new Mesh(geo, new MeshBasicMaterial({ fog: false, color, side: DoubleSide, toneMapped: false }));
      };
      g.add(ribbon((s) => roadHalf(path, s), '#30343a', 0.4));
      g.add(ribbon(() => path.data.laneWidth * 2.5, '#5a6470', 0.5));
    }
    const problems = layoutViolations(path, layout, roadHalf);
    return { g, counts, problems, mats: [mat], geos: [unit] };
  }, [path, map]);

  useEffect(() => {
    const el = document.createElement('div');
    el.className = 'layout-legend';
    el.style.cssText = 'position:fixed;left:8px;top:8px;z-index:9999;background:rgba(0,0,0,.72);color:#fff;font:12px/1.45 ui-monospace,monospace;padding:8px 10px;border-radius:6px;pointer-events:none;max-width:340px';
    el.innerHTML = `<b>Glacier layout debug</b><br>${built.counts.join('<br>')}<br><span style="color:#ffd700">■</span> boost pickups<br>` +
      (built.problems.length ? `<span style="color:#ff6b6b">${built.problems.length} clearance problems</span><br>${built.problems.slice(0, 6).join('<br>')}` : '<span style="color:#6bff8a">clearance: all clear</span>');
    document.body.appendChild(el);
    // the game's screens (title, HUD) hide and unblur, so the scene reads (`&layoutUi=1` keeps them)
    const style = document.createElement('style');
    if (!params.has('layoutUi')) style.textContent = 'body *{visibility:hidden!important;filter:none!important;backdrop-filter:none!important}body canvas,.layout-legend,.layout-legend *{visibility:visible!important}';
    document.head.appendChild(style);
    if (built.problems.length) console.warn('[layoutDebug]', built.problems);
    return () => { el.remove(); style.remove(); };
  }, [built]);

  useEffect(() => {
    const v = params.get('layoutView');
    if (v) {
      const [s, lat] = v.split(',').map(Number);
      frameShared.viewS = s ?? NaN;
      frameShared.viewLat = lat ?? 0;
    }
    if (!map) return;
    const fog = scene.fog;
    scene.fog = null;
    return () => { scene.fog = fog; };
  }, [scene, map]);

  // map camera: straight down over the course (runs after the chase camera, which mounts earlier)
  const view = useMemo(() => {
    if (!map) return null;
    const ms = params.get('mapS');
    let lo = new Vector3(Infinity, Infinity, Infinity), hi = new Vector3(-Infinity, -Infinity, -Infinity);
    if (ms !== null) {
      const s = Number(ms), r = Number(params.get('mapR') ?? 80);
      const i = Math.round((s - path.s0) / path.step);
      const c = new Vector3(path.pos[i * 3]!, path.pos[i * 3 + 1]!, path.pos[i * 3 + 2]!);
      lo = c.clone().subScalar(r); hi = c.clone().addScalar(r);
    } else {
      for (let i = 0; i < path.n; i++) { const p = new Vector3(path.pos[i * 3]!, path.pos[i * 3 + 1]!, path.pos[i * 3 + 2]!); lo.min(p); hi.max(p); }
      const lay = glacierLayout(path);
      for (const p of lay.lighthouse) { lo.min(new Vector3(...p.pos)); hi.max(new Vector3(...p.pos)); }
    }
    const c = lo.clone().add(hi).multiplyScalar(0.5);
    const span = Math.max(hi.x - lo.x, hi.z - lo.z) * 0.62;
    return { c, h: span / Math.tan((camera.fov * Math.PI) / 360) + hi.y - c.y };
  }, [map, path, camera]);
  useFrame(() => {
    if (!view) return;
    // the map shows only the layout and the road ribbons (the terrain streams around the player and the sky dome
    // would hide the course from up here)
    for (const o of scene.children) if (o !== built.g && o.type !== 'Light' && !(o as { isLight?: boolean }).isLight) o.visible = false;
    scene.background = MAP_BG;
    camera.position.set(view.c.x, view.c.y + view.h, view.c.z + 0.01);
    camera.up.set(0, 0, -1);
    camera.lookAt(view.c);
    camera.far = Math.max(camera.far, view.h * 2 + 400);
    camera.updateProjectionMatrix();
  });

  useEffect(() => () => { for (const g of built.geos) g.dispose(); for (const m of built.mats) m.dispose(); }, [built]);
  return <primitive object={built.g} />;
}
