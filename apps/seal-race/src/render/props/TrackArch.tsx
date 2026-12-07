/**
 * <TrackArch>: a start or finish arch, ready to drop into a track scene.
 * It uses the arch GLB (public/models/start-finish-arch.glb)
 * stretched to the full road width, with the track's logo plaque on both
 * faces (trackArchParts in arch.ts), or the code-built arch when the GLB is
 * missing. `matrix` is an UNSCALED track-frame matrix at the arch position
 * (e.g. Track.tsx's `frameMatrix(path, s, 0, -0.1)`).
 *
 * Ice Canyon's START gate is the canyon tunnel portal instead (the
 * 'canyon-tunnel-portal', standing free: no hill or tube), its clear opening
 * spanning the start pad, decorated face toward the grid, the mint 3D logo on
 * its crown front and back. The finish keeps the stone arch.
 *
 * Kept out of props/index.ts on purpose: it reads the ModelLibrary, which
 * itself imports the props index.
 */
import { useMemo } from 'react';
import { Group, Mesh } from 'three';
import type { Material, Matrix4 } from 'three';
import { getModel } from '../models/ModelLibrary';
import { ARCH_GLB, archLogo3D, floatGeometry, logoModelFor, trackArchParts } from './arch';
import type { TrackArchOpts } from './arch';
import { iceLook } from './iceLook';
import { softenMap } from './softMap';
import { profile } from '../look/quality';
import type { PropPart } from './types';

/** The canyon portal's measured opening (unit space, ASSETS): half width, crown height, frame depth. */
const GATE = { model: 'canyon-tunnel-portal', half: 0.295, crown: 0.675, backZ: 0.133 } as const;
/** Pushed this far past the arch position (m), so its back stays well clear of the pods. */
const GATE_AHEAD = 17;
/** Height (and depth) relative to the width scale. */
const GATE_Y = 0.5;

const gateCache = new Map<string, PropPart[]>();
/** The start gate's parts in metres, facing +Z (the caller turns it to face the grid), or null without the GLB. */
function startGateParts(o: TrackArchOpts): PropPart[] | null {
  const m = getModel(GATE.model);
  const logo = getModel(logoModelFor(o.track));
  if (m.source !== 'glb') return null;
  const key = `${o.clearHalf.toFixed(3)}|${logo.source}`;
  const hit = gateCache.get(key);
  if (hit) return hit;
  // X spans the pad; Y/Z lower, like the stone arch, so the crown and logo stay in the countdown camera's view
  const k = o.clearHalf / GATE.half, ky = k * GATE_Y;
  // POLISH (touch-up): calmer up close: coarser, fainter crack cells, no snow glitter, and the painted surface
  // read half from a softer mip (it was sparkly and noisy at the countdown camera)
  const look = (mat: Material) => softenMap(iceLook(mat, { key: 'start-gate-canyon', transmission: 0.3, keepTransmission: true, cracks: 0.1, crackScale: 0.25, rim: 0.45, snow: false }), { bias: 2, keep: 0.5, normal: 0.6, lite: profile().tier === 'low' });
  const parts: PropPart[] = m.parts.map((p) => ({ ...p, geometry: floatGeometry(p.geometry).scale(k, ky, ky), material: look(p.material) }));
  if (logo.source === 'glb') {
    // on the crown, front and back; sized like the stone arches' logo
    const crown = GATE.crown * ky;
    const sy = (o.clearHalf / ARCH_GLB.openingHalf) * 0.58;
    const d = ARCH_GLB.panelH * 1.3 * sy;
    // a emblem hanging just under the keystone, the front and back discs back to back on the
    // gate's mid plane: one disc seen from either side (never a doubled, offset pair); in view of
    // the countdown camera, its lower edge ~8 m above the road
    const y = crown - d * 0.56;
    parts.push(...archLogo3D(logo.parts, d, y, 0.01, o.track).map((p) => ({ ...p, name: 'logo' })));
  }
  gateCache.set(key, parts);
  return parts;
}

export function buildTrackArch(o: TrackArchOpts, matrix: Matrix4): Group {
  const gate = o.kind === 'start' && o.track === 'ice-canyon' ? startGateParts(o) : null;
  if (gate) {
    const g = new Group();
    g.name = 'start-gate-canyon';
    // decorated (+Z) face toward the grid, i.e. against the direction of travel
    const turn = new Group();
    turn.rotation.y = Math.PI;
    turn.position.z = GATE_AHEAD;
    for (const p of gate) {
      const mesh = new Mesh(p.geometry, p.material);
      mesh.name = `arch-gate-${p.name ?? 'part'}`;
      mesh.castShadow = p.name !== 'logo';
      mesh.receiveShadow = true;
      if (p.name === 'logo') mesh.renderOrder = 1;
      turn.add(mesh);
    }
    g.add(turn);
    g.matrixAutoUpdate = false;
    g.matrix.copy(matrix);
    g.matrixWorldNeedsUpdate = true;
    return g;
  }
  const m = getModel('start-finish-arch');
  const logo = getModel(logoModelFor(o.track));
  const parts = trackArchParts(o, m.source === 'glb' ? m.parts : null, logo.source === 'glb' ? logo.parts : null);
  const g = new Group();
  for (const p of parts) {
    const mesh = new Mesh(p.geometry, p.material);
    mesh.name = `arch-${p.name ?? 'part'}`;
    mesh.castShadow = p.name !== 'logo';
    mesh.receiveShadow = true;
    if (p.name === 'logo') mesh.renderOrder = 1;
    g.add(mesh);
  }
  g.matrixAutoUpdate = false;
  g.matrix.copy(matrix);
  g.matrixWorldNeedsUpdate = true;
  return g;
}

export function TrackArch({ matrix, ...o }: TrackArchOpts & { matrix: Matrix4 }) {
  const obj = useMemo(() => buildTrackArch(o, matrix), [o.track, o.kind, o.clearHalf, o.height, matrix]); // eslint-disable-line react-hooks/exhaustive-deps
  return <primitive object={obj} />;
}
