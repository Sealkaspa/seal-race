/**
 * Ice Canyon's landmarks from the models, drawn at the placements of canyonLayout.ts (which owns where
 * everything goes and its lane / camera clearance):
 *  - the ice crystal arch (canyon-crystal-arch) as the finish gate, the official Kaspa logo file as a plaque on its
 *    keystone (front and back), and the same arch without the logo over the final straight;
 *  - the snowy rope bridges (canyon-rope-bridge) high over the gorge and across the spiral's top loop, with
 *    penguins cheering on the decks (the bobbing code penguins of the Glacier finish, one instanced draw);
 *  - the frozen shipwreck (canyon-shipwreck) locked in the lake ice on the outside of the lake bend;
 *  - the ice platforms (canyon-ice-platform) as spectator perches with penguins, on the lake ice and as ledges in
 *    the gorge walls; the narwhal's leap out of an ice hole beside the road (CanyonNarwhal.tsx);
 *  - Glacier Run's furniture placed with the canyon's own geometry: seal statues (start, and a pair past the
 *    finish arch) with logo plaques, signposts (ZIGZAGS, DIVE HOLE, WATERFALL SHORTCUT, FINISH ...), arrow signs
 *    round the lake bend, fish barrels beside the boost pickups, a few crystal clumps and puffins on fence posts.
 * Nothing collides and the sim is untouched. Everything repeated is instanced, with distance LOD (LodProp); no
 * reflections or post effects are added.
 */
import { useEffect, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import { CanvasTexture, Color, Group, Matrix4, Mesh, MeshStandardMaterial, PlaneGeometry, SRGBColorSpace, Vector3 } from 'three';
import type { BufferGeometry, Material, WebGLProgramParametersWithUniforms } from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { getModel } from '../models/ModelLibrary';
import type { TrackPath } from '../trackPath';
import { LOOK_TIME } from '../look/materials';
import { frameShared } from '../shared';
import { PLAYER_SEAT } from '../../game/loop';
import { LodProp } from './LodProp';
import { freezeStatic } from './freezeStatic';
import { iceLook } from './iceLook';
import { logoDecals, placementMatrix } from './GlacierLandmarks';
import { spectatorMeshes } from './GlacierFinish';
import { CanyonNarwhal } from './CanyonNarwhal';
import { ARCH_FACE_Z, ARCH_LOGO_Y, canyonLayout } from './canyonLayout';

export const CRYSTAL_ARCH = 'canyon-crystal-arch';
export const ROPE_BRIDGE = 'canyon-rope-bridge';
export const SHIPWRECK = 'canyon-shipwreck';
export const PLATFORM = 'canyon-ice-platform';
/** Is the crystal arch loaded (then it replaces the stone finish arch)? */
export const hasCrystalArch = (): boolean => getModel(CRYSTAL_ARCH).source === 'glb';

/** The logo plaque on the arch's keystone (model units: width; the face is ARCH_FACE_Z before the depth squash). */
const ARCH_LOGO_D = 0.085;
const TURN = new Matrix4().makeRotationY(Math.PI);

const archLook = (m: Material) => iceLook(m, { key: CRYSTAL_ARCH, transmission: 0, cracks: 0.1, rim: 0.5 });
const bridgeLook = (m: Material) => iceLook(m, { key: ROPE_BRIDGE, transmission: 0, cracks: 0.06, rim: 0.35 });
const platformLook = (m: Material) => iceLook(m, { key: PLATFORM, transmission: 0, cracks: 0.18, rim: 0.7 });
const shipLook = (m: Material) => iceLook(m, { key: SHIPWRECK, transmission: 0, cracks: 0.12, rim: 0.45 });
const statueLook = (m: Material) => iceLook(m, { key: 'glacier-seal-statue', transmission: 0, cracks: 0.1, rim: 0.6 });
const crystalLook = (m: Material) => iceLook(m, { key: 'glacier-crystal', transmission: 0, cracks: 0.15, rim: 0.7 });

// ------------------------------------------------------------------ signposts (the Glacier signpost's board)
const SIGNPOST = 'glacier-signpost';
const BOARD: { y: number; z: number; w: number; h: number } = { y: 0.68, z: 0.078, w: 0.7, h: 0.25 };
const CELL_W = 1024, CELL_H = 360;
const FONT = "ui-rounded, 'SF Pro Rounded', 'Nunito', 'Arial Rounded MT Bold', system-ui, -apple-system, 'Segoe UI', sans-serif";

/** "FINISH 500 m" reads FINISH over 500 m; "WATERFALL SHORTCUT" over two lines; anything else on one. */
function signLines(text: string): [string, string | undefined, boolean] {
  const m = /^FINISH (.+)$/.exec(text);
  if (m) return ['FINISH', m[1], true];
  const w = text.split(' ');
  return w.length > 1 && text.length > 10 ? [w[0]!, w.slice(1).join(' '), false] : [text, undefined, false];
}
function signAtlas(texts: string[]): CanvasTexture {
  const c = document.createElement('canvas');
  c.width = CELL_W;
  c.height = CELL_H * texts.length;
  const g = c.getContext('2d')!;
  texts.forEach((text, i) => {
    const [main, sub, gold] = signLines(text);
    const cy = i * CELL_H + CELL_H / 2;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    g.lineWidth = 16;
    g.strokeStyle = 'rgba(8, 40, 52, 0.55)';
    const line = (t: string, size: number, y: number, fill: string) => {
      g.font = `900 ${size}px ${FONT}`;
      const fit = Math.min(1, (CELL_W * 0.92) / g.measureText(t).width);
      g.font = `900 ${Math.floor(size * fit)}px ${FONT}`;
      g.strokeText(t, CELL_W / 2, y);
      g.fillStyle = fill;
      g.fillText(t, CELL_W / 2, y);
    };
    if (!sub) line(main, 170, cy, '#f6fbfc');
    else if (gold) { line(main, 150, cy - 62, '#f6fbfc'); line(sub, 112, cy + 84, '#ffd88a'); }
    else { line(main, 135, cy - 72, '#f6fbfc'); line(sub, 135, cy + 78, '#f6fbfc'); }
  });
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

// ------------------------------------------------------------------ puffins (as on Glacier Run: look about, hop, flap when a seal goes by)
const PUFFIN = 'glacier-puffin';
const puffinPlayer = { value: new Vector3(0, -1e4, 0) };
function puffinLook(src: Material): Material {
  const m = (src as MeshStandardMaterial).clone();
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uTime = LOOK_TIME;
    sh.uniforms.uPlayer = puffinPlayer;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform vec3 uPlayer;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
#ifdef USE_INSTANCING
  vec3 ip = vec3(instanceMatrix[3]);
  float ph = fract(sin(dot(ip.xz, vec2(12.9898, 78.233))) * 43758.5453);
  float tt = uTime + ph * 40.0;
  float near = 1.0 - smoothstep(6.0, 22.0, distance(ip, uPlayer));
  float look = sin(tt * 0.8) * smoothstep(0.2, 0.7, sin(tt * 0.21 + ph * 6.0)) * 0.7;
  float hw = smoothstep(0.5, 0.75, position.y);
  float cs = cos(look * hw), sn = sin(look * hw);
  transformed.xz = mat2(cs, -sn, sn, cs) * transformed.xz;
  float hopGate = max(step(0.9, fract(tt * 0.09)), near);
  transformed.y += abs(sin(tt * (5.0 + near * 4.0))) * (0.06 + near * 0.16) * hopGate;
  float wing = smoothstep(0.22, 0.38, abs(position.x)) * smoothstep(0.2, 0.35, position.y) * (1.0 - smoothstep(0.55, 0.7, position.y));
  float flap = sin(tt * 22.0) * (0.25 + 0.75 * near) * max(step(0.93, fract(tt * 0.13 + 0.5)), near);
  transformed.x += sign(position.x) * wing * max(0.0, flap) * 0.12;
  transformed.y += wing * flap * 0.08;
#endif`);
  };
  m.customProgramCacheKey = () => 'canyon-puffin-life';
  return m;
}

// ------------------------------------------------------------------ component
export function CanyonLandmarks({ path }: { path: TrackPath }) {
  const built = useMemo(() => {
    const layout = canyonLayout(path);
    const root = new Group();
    root.name = 'canyon-landmarks';
    const own: BufferGeometry[] = [];
    const mats: Material[] = [];
    const has = (n: string) => getModel(n).source === 'glb';
    const all = (ps: typeof layout.bridges) => ps.map((p) => placementMatrix(p));
    // the arches: the finish gate with the official logo on its keystone (front for the arriving seals, back for
    // the finish camera); the straight's arch plain
    const finishArch = has(CRYSTAL_ARCH) ? all(layout.finishArch) : [];
    const arches = has(CRYSTAL_ARCH) ? [...finishArch, ...all(layout.straightArches)] : [];
    for (const z of [ARCH_FACE_Z + 0.004, -(ARCH_FACE_Z + 0.004)]) {
      // the matrices squash z by ARCH_DEPTH (placementMatrix): the plaque sits on the squashed face; the back one turned round
      const plaque = logoDecals(finishArch.map((m) => (z < 0 ? m.clone().multiply(TURN) : m)), [0, ARCH_LOGO_Y, Math.abs(z)], ARCH_LOGO_D, 0.2);
      if (plaque) { root.add(plaque); own.push(plaque.geometry); }
    }
    const bridges = has(ROPE_BRIDGE) ? all(layout.bridges) : [];
    const platforms = has(PLATFORM) ? all(layout.platforms) : [];
    // the penguins on the bridge decks and on the ice platforms (one instanced draw; only with their perches)
    const penguins = [...(bridges.length ? all(layout.penguins) : []), ...(platforms.length ? all(layout.perchPenguins) : [])];
    if (penguins.length) {
      const crowd = spectatorMeshes({ penguins, seals: [] });
      crowd.group.name = 'bridge-penguins';
      root.add(crowd.group);
      own.push(...crowd.own);
      mats.push(...crowd.mats);
    }
    const ship = has(SHIPWRECK) ? all(layout.shipwreck) : [];
    // statues and their plaques
    const statues = has('glacier-seal-statue') ? all(layout.sealStatues) : [];
    const plaque = logoDecals(statues, [0, 0.165, 0.378], 0.12, 0.15);
    if (plaque) { root.add(plaque); own.push(plaque.geometry); }
    // signposts and their words (one atlas, one draw)
    const posts = has(SIGNPOST) ? layout.signposts : [];
    const signs = all(posts);
    if (posts.length) {
      const texts = posts.map((p) => p.text ?? '');
      const atlas = signAtlas(texts);
      const geos = posts.map((_, i) => {
        const g = new PlaneGeometry(BOARD.w, BOARD.h);
        const uv = g.getAttribute('uv');
        for (let k = 0; k < uv.count; k++) uv.setY(k, (texts.length - 1 - i + uv.getY(k)) / texts.length);
        g.translate(0, BOARD.y, BOARD.z);
        g.applyMatrix4(signs[i]!);
        return g;
      });
      const words = new Mesh(mergeGeometries(geos)!, new MeshStandardMaterial({
        map: atlas, transparent: true, alphaTest: 0.04, roughness: 0.6, emissive: new Color('#ffffff'), emissiveMap: atlas, emissiveIntensity: 0.18,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
      }));
      for (const g of geos) g.dispose();
      words.name = 'sign-words';
      words.renderOrder = 1;
      root.add(words);
      own.push(words.geometry);
      mats.push(words.material as Material);
    }
    const chevs = has('glacier-arrow-sign') ? layout.chevrons : [];
    const chevR = all(chevs.filter((p) => !p.mirror));
    const chevL = all(chevs.filter((p) => p.mirror));
    const barrels = has('glacier-fish-barrel') ? all(layout.fishBarrels) : [];
    const puffins = has(PUFFIN) ? all(layout.puffins) : [];
    const crystalsOn = has('glacier-crystal-a') && has('glacier-crystal-b');
    const crystals: Matrix4[][] = [[], []];
    if (crystalsOn) for (const p of layout.crystals) crystals[(p.variant ?? 0) % 2]!.push(placementMatrix(p));
    freezeStatic(root);
    return { root, own, mats, arches, bridges, ship, platforms, statues, signs, chevR, chevL, barrels, puffins, crystals };
  }, [path]);
  useEffect(() => () => { for (const g of built.own) g.dispose(); for (const m of built.mats) m.dispose(); }, [built]);
  useFrame(() => {
    const p = PLAYER_SEAT * 3;
    puffinPlayer.value.set(frameShared.pos[p] ?? 0, frameShared.pos[p + 1] ?? -1e4, frameShared.pos[p + 2] ?? 0);
  });
  return (
    <>
      <primitive object={built.root} />
      {built.arches.length > 0 && <LodProp name={CRYSTAL_ARCH} matrices={built.arches} near={160} far={900} shadow={60} look={archLook} />}
      {built.bridges.length > 0 && <LodProp name={ROPE_BRIDGE} matrices={built.bridges} near={120} far={600} shadow={40} look={bridgeLook} />}
      {built.platforms.length > 0 && <LodProp name={PLATFORM} matrices={built.platforms} near={70} far={400} shadow={30} look={platformLook} />}
      <CanyonNarwhal path={path} />
      {built.ship.length > 0 && <LodProp name={SHIPWRECK} matrices={built.ship} near={150} far={700} shadow={40} look={shipLook} />}
      {built.statues.length > 0 && <LodProp name="glacier-seal-statue" matrices={built.statues} near={70} far={500} shadow={45} look={statueLook} />}
      {built.signs.length > 0 && <LodProp name={SIGNPOST} matrices={built.signs} near={45} far={300} shadow={25} />}
      {built.chevR.length > 0 && <LodProp name="glacier-arrow-sign" matrices={built.chevR} near={45} far={300} shadow={20} />}
      {built.chevL.length > 0 && <LodProp name="glacier-arrow-sign" matrices={built.chevL} near={45} far={300} shadow={20} mirror />}
      {built.barrels.length > 0 && <LodProp name="glacier-fish-barrel" matrices={built.barrels} near={30} far={200} shadow={20} />}
      {built.puffins.length > 0 && <LodProp name={PUFFIN} matrices={built.puffins} near={25} far={130} shadow={0} look={puffinLook} />}
      {built.crystals.map((m, i) => m.length > 0 && <LodProp key={i} name={i ? 'glacier-crystal-b' : 'glacier-crystal-a'} matrices={m} near={45} far={280} shadow={20} look={crystalLook} />)}
    </>
  );
}
