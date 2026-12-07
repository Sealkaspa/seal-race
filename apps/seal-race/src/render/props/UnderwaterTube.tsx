/**
 * The underwater tube from the two models (the dive route):
 *  - `underwater-tube-glass`: one 0.60-long glass segment (the transparent
 *    shell plus the opaque ice curb strips), origin at the floor centre, +Z
 *    along the tube. No floor: the track surface stays code (CanyonEnv).
 *  - `underwater-tube-arch`: a frosted ice arch with teal dashes in its
 *    emissive texture, at every 2nd glass segment.
 * Shared units: glass half width 0.40 (curbs x = 0.20..0.40, lanes inside
 * x = ±0.20), straight sides to 0.247, top at 0.513. Both are scaled
 * uniformly by s = floor half width / 0.40 and laid end to end along the
 * dive spline by CanyonEnv (`tubeLayout`), aligned to its tangent.
 *
 * Glass: very transparent, double sided, no depth write (drawn after the
 * opaque scene), a fresnel rim and scrolling caustics (u round the profile,
 * v along the tube). Arch: its baked texture, the emissive dashes at ~2.6
 * (bloom) with a slow pulse travelling along the tube.
 *
 * Draws: the tube is cut into runs of CHUNK_ARCHES arches
 * (twice as many glass segments), one InstancedMesh per part per run, each
 * with its own bounding sphere, so frustum culling drops the runs out of view
 * (one InstancedMesh over the whole route was never culled: ~255k triangles on
 * every Ice Canyon frame). `TubeGroup.update(camera)` hides runs farther than
 * TUBE_VIS_M (the lake ice and the underwater fog hide them long before) and
 * swaps the arches beyond ARCH_NEAR_M to the 1.2k-triangle LOD.
 */
import { DoubleSide, Group, InstancedMesh, Sphere, Vector3 } from 'three';
import type { Material, Matrix4, MeshStandardMaterial, WebGLProgramParametersWithUniforms } from 'three';
import { getModel } from '../models/ModelLibrary';
import { LOOK_TIME } from '../look/materials';

/** Model units: glass half width, segment length. */
export const TUBE_HALF = 0.4;
export const TUBE_SEG = 0.6;
/** Curb strip centre (model units from the axis) and its top height. */
export const TUBE_CURB_X = 0.3;
export const TUBE_CURB_Y = 0.03;

const glassCache = new WeakMap<Material, Material>();
function glassMaterial(src: Material): Material {
  const hit = glassCache.get(src);
  if (hit) return hit;
  const m = (src as MeshStandardMaterial).clone();
  m.name = 'tube/glass';
  m.transparent = true;
  m.depthWrite = false;
  m.side = DoubleSide;
  // one draw for both faces at 10 % opacity (the two-pass default drew it twice and re-derived its program each frame)
  m.forceSinglePass = true;
  m.opacity = 0.1;
  m.roughness = 0.06;
  m.metalness = 0;
  m.envMapIntensity = 1.3;
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uTime = LOOK_TIME;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vTubeObj;\nvarying vec3 vTubeW;')
      .replace('#include <project_vertex>', `#include <project_vertex>
        vTubeObj = position;
        vec4 tubeW = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          tubeW = instanceMatrix * tubeW;
        #endif
        vTubeW = (modelMatrix * tubeW).xyz;`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform float uTime;
        varying vec3 vTubeObj;
        varying vec3 vTubeW;`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        {
          // u: round the profile; v: along the tube (world x + z is a fine stand-in along a gentle spline)
          // (never atan(0, 0): undefined on the GPU, a NaN would black out the bloom)
          float u = atan(vTubeObj.x, vTubeObj.y - 0.18 + 1e-3) * 1.6;
          float v = (vTubeW.x + vTubeW.z) * 0.35;
          float c1 = sin(u * 5.3 + sin(v * 1.7 + uTime * 0.9) * 1.6) * sin(v * 2.3 - uTime * 0.7 + sin(u * 3.1) * 1.4);
          float c2 = sin(u * 9.1 - uTime * 0.5 + v * 0.6) * sin(v * 3.7 + u * 1.3 + uTime * 1.1);
          float caustic = smoothstep(0.55, 0.98, abs(c1)) * 0.7 + smoothstep(0.75, 1.0, abs(c2)) * 0.4;
          float fres = pow(clamp(1.0 - abs(dot(normalize(vNormal), normalize(vViewPosition))), 0.0, 1.0), 3.0);
          totalEmissiveRadiance += vec3(0.45, 0.95, 0.92) * (caustic * 0.28 + fres * 0.35);
          diffuseColor.a = clamp(diffuseColor.a + fres * 0.32 + caustic * 0.07, 0.0, 0.65);
        }`);
  };
  m.customProgramCacheKey = () => 'tube-glass';
  glassCache.set(src, m);
  return m;
}

const archCache = new WeakMap<Material, Material>();
function archMaterial(src: Material): Material {
  const hit = archCache.get(src);
  if (hit) return hit;
  const m = (src as MeshStandardMaterial).clone();
  m.name = 'tube/arch';
  m.emissiveIntensity = 2.6;
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uTime = LOOK_TIME;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vArchAlong;')
      .replace('#include <project_vertex>', `#include <project_vertex>
        #ifdef USE_INSTANCING
          vArchAlong = (instanceMatrix[3].x + instanceMatrix[3].z) * 0.12;
        #else
          vArchAlong = 0.0;
        #endif`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nvarying float vArchAlong;')
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        // a slow pulse travelling along the tube
        totalEmissiveRadiance *= 0.72 + 0.4 * (0.5 + 0.5 * sin(uTime * 1.3 - vArchAlong));`);
  };
  m.customProgramCacheKey = () => 'tube-arch';
  archCache.set(src, m);
  return m;
}

/** Arches per culled run (the glass segments go with them: two per arch). */
const CHUNK_ARCHES = 4;
/** Runs whose bounding sphere is farther than this (m) are not drawn. */
export const TUBE_VIS_M = 140;
/** Arches nearer than this (m, to the run's sphere) keep the hero model; farther ones use the LOD. */
export const ARCH_NEAR_M = 30;
/** Test switch: draw every run with hero arches (the old cost, for A/B). */
export const tubeDebug = { noCull: false };
if (typeof window !== 'undefined') (window as unknown as { __sealTube: typeof tubeDebug }).__sealTube = tubeDebug;

interface TubeRun { group: Group; sphere: Sphere; hero: InstancedMesh[]; lod: InstancedMesh[] }

/** The tube's draws, culled per run; call `update` every frame (or every few) with the camera position. */
export interface TubeGroup extends Group { update(cam: Vector3): void }

type Part = { name?: string; geometry: InstancedMesh['geometry']; material: Material };

/** The tube's instanced draws (glass shell, curbs, arches) for the given segment and arch matrices. */
export function tubeGroup(glass: Matrix4[], arches: Matrix4[]): TubeGroup {
  const g = new Group() as TubeGroup;
  g.name = 'underwater-tube';
  const inst = (parent: Group, p: Part, mat: Material, mats: Matrix4[], order: number, name: string): InstancedMesh => {
    const mesh = new InstancedMesh(p.geometry, mat, mats.length);
    mats.forEach((m, i) => mesh.setMatrixAt(i, m));
    mesh.computeBoundingSphere();
    mesh.renderOrder = order;
    mesh.receiveShadow = true;
    mesh.name = name;
    parent.add(mesh);
    return mesh;
  };
  const glassParts = getModel('underwater-tube-glass').parts;
  const archParts = getModel('underwater-tube-arch').parts;
  const lodModel = getModel('underwater-tube-arch-lod1');
  // the LOD drawn with the hero's material (same UV layout); none when its file is missing
  const lodParts: Part[] = lodModel.source === 'glb' ? lodModel.parts.map((p, i) => ({ geometry: p.geometry, material: (archParts[i] ?? archParts[0]!).material })) : [];
  const runs: TubeRun[] = [];
  const nRuns = Math.max(1, Math.ceil(arches.length / CHUNK_ARCHES));
  for (let r = 0; r < nRuns; r++) {
    // arch k sits on glass segment 2k: a run owns its arches and their glass segments (the last run takes the rest)
    const a = arches.slice(r * CHUNK_ARCHES, (r + 1) * CHUNK_ARCHES);
    const gl = glass.slice(r * CHUNK_ARCHES * 2, r === nRuns - 1 ? glass.length : (r + 1) * CHUNK_ARCHES * 2);
    if (!a.length && !gl.length) continue;
    const run = new Group();
    run.name = `tube-run-${r}`;
    const meshes: InstancedMesh[] = [];
    // the transparent shell after the opaque curbs and the seal; the curb strips stay as they are
    if (gl.length) for (const p of glassParts) {
      const isGlass = (p.material as MeshStandardMaterial).transparent;
      meshes.push(inst(run, p, isGlass ? glassMaterial(p.material) : p.material, gl, isGlass ? 4 : 0, isGlass ? 'tube-glass' : 'tube-curb'));
    }
    const hero = a.length ? archParts.map((p) => inst(run, p, archMaterial(p.material), a, 0, 'tube-arch')) : [];
    const lod = a.length ? lodParts.map((p) => inst(run, p, archMaterial(p.material), a, 0, 'tube-arch-lod')) : [];
    for (const m of lod) m.visible = false;
    const sphere = new Sphere();
    for (const m of [...meshes, ...hero]) if (m.boundingSphere) sphere.isEmpty() ? sphere.copy(m.boundingSphere) : sphere.union(m.boundingSphere);
    g.add(run);
    runs.push({ group: run, sphere, hero, lod });
  }
  g.update = (cam: Vector3) => {
    for (const r of runs) {
      const d = Math.max(0, r.sphere.distanceToPoint(cam));
      r.group.visible = tubeDebug.noCull || d < TUBE_VIS_M;
      const near = tubeDebug.noCull || !r.lod.length || d < ARCH_NEAR_M;
      for (const m of r.hero) m.visible = near;
      for (const m of r.lod) m.visible = !near;
    }
  };
  return g;
}
