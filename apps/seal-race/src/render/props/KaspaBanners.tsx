/**
 * The Kaspa banner (`kaspa-banner`, 1 unit tall, pole at the origin, cloth hanging to +X from a
 * gold rod at y 0.93) with waving cloth and the OFFICIAL logo as a decal over the painted K.
 *  - Cloth: one mesh with the pole, so the wave is by position: weight
 *    smoothstep(0.035, 0.28, x) * (1 - smoothstep(0.88, 0.93, y)); the pole (x < 0.035) and the rod stay
 *    still. A travelling sine across the cloth plus a slower gust, phase per banner from its position.
 *  - Logo: the real file (brand/kaspa-logo-official.png) on a disc at the painted disc's centre
 *    (0.127, 0.683, front z 0.026, radius 0.074), drawn with the same wave so it rides the cloth. The
 *    painted glyph underneath is never redrawn; the decal simply covers it.
 */
import { useCallback } from 'react';
import { CircleGeometry, DoubleSide, Group, InstancedMesh, MeshStandardMaterial } from 'three';
import type { Material, Matrix4, WebGLProgramParametersWithUniforms } from 'three';
import { LOOK_TIME } from '../look/materials';
import { kaspaLogoTexture } from './arch';
import { LodProp } from './LodProp';

const OFFICIAL_LOGO = 'brand/kaspa-logo-official.png';

const WAVE = /* glsl */ `
  {
    float bw = smoothstep(0.035, 0.28, transformed.x) * (1.0 - smoothstep(0.88, 0.93, transformed.y));
    float bph = 0.0;
    #ifdef USE_INSTANCING
      bph = fract(sin(dot(instanceMatrix[3].xyz, vec3(12.9898, 78.233, 37.719))) * 43758.5453) * 6.2832;
    #endif
    float gust = 0.6 + 0.4 * sin(uTime * 0.7 + bph);
    float wave = sin(uTime * 3.1 - transformed.x * 26.0 + transformed.y * 6.0 + bph) * 0.022
               + sin(uTime * 1.9 - transformed.x * 14.0 + bph * 1.7) * 0.012;
    transformed.z += wave * bw * gust;
    transformed.x -= abs(wave) * bw * 0.15;
  }`;

function wavePatch(m: Material, key: string): Material {
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uTime = LOOK_TIME;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${WAVE}`);
  };
  m.customProgramCacheKey = () => key;
  return m;
}

const clothCache = new WeakMap<Material, Material>();
function clothMaterial(src: Material): Material {
  let m = clothCache.get(src);
  if (!m) {
    m = (src as MeshStandardMaterial).clone();
    m.name = 'banner/cloth';
    m.side = DoubleSide;
    wavePatch(m, 'kaspa-banner-cloth');
    clothCache.set(src, m);
  }
  return m;
}

let decalMat: MeshStandardMaterial | null = null;
function logoDecal(matrices: Matrix4[]): Group | null {
  if (!matrices.length) return null;
  decalMat ??= wavePatch(new MeshStandardMaterial({
    map: kaspaLogoTexture(OFFICIAL_LOGO), transparent: true, alphaTest: 0.05, roughness: 0.55, polygonOffset: true, polygonOffsetFactor: -2,
  }), 'kaspa-banner-logo') as MeshStandardMaterial;
  // the disc in the banner's own units, so the shared wave (by position) moves it with the cloth
  const geo = new CircleGeometry(0.084, 40).translate(0.13, 0.684, 0.03);
  const mesh = new InstancedMesh(geo, decalMat, matrices.length);
  matrices.forEach((m, i) => mesh.setMatrixAt(i, m));
  mesh.computeBoundingSphere();
  mesh.name = 'banner-logo';
  const g = new Group();
  g.add(mesh);
  return g;
}

export function KaspaBanners({ matrices }: { matrices: Matrix4[] }) {
  const look = useCallback((m: Material) => clothMaterial(m), []);
  if (!matrices.length) return null;
  return <LodProp name="kaspa-banner" matrices={matrices} near={45} far={260} shadow={25} look={look} extra={logoDecal} />;
}
