/**
 * The painted backdrops wrapped on rings round the camera: Glacier's
 * far mountains (~820 m, most haze, slowest parallax) and mid hills (~310 m,
 * sharper, faster parallax); Ice Canyon's far ice cliffs and spires. Each
 * picture repeats round the full circle, each copy crossfading into the next
 * over its last 16 % (no seam, no mirror symmetry) and its base melts into the ground fog with drifting wisps.
 *
 * Veil safety: the WebP files carry edge-bled colour under alpha = 0 (no dark
 * or white fringes), fully transparent texels are discarded, the rings skip
 * the scene fog (they run their own light haze), never write depth and are
 * drawn right after the sky (renderOrder -9..-5), so nothing in the scene is
 * ever drawn over by a ring and the sky behind a peak stays untouched.
 */
import { useMemo, useRef } from 'react';
import { useFrame, useLoader } from '@react-three/fiber';
import {
  BufferGeometry, CanvasTexture, Color, DoubleSide, Float32BufferAttribute, Group, InstancedMesh, MeshBasicMaterial, ClampToEdgeWrapping,
  Object3D, PlaneGeometry, SRGBColorSpace, ShaderMaterial, TextureLoader,
} from 'three';
import { vistaState } from '../fx/vista';
import type { Texture } from 'three';
import { FOG_GLSL, NOISE_GLSL, fogUniforms, skyTime } from './common';
import type { TrackExtent } from './common';
import type { RingLayer, SkyPreset } from './presets';
import { assetUrl } from '../assets';

/** Skyline of glacier-mid.webp: first opaque row per 1/64 of the width, as a fraction from the top. */
const MID_SKYLINE = [0.378, 0.359, 0.346, 0.342, 0.345, 0.355, 0.373, 0.399, 0.429, 0.456, 0.466, 0.457, 0.439, 0.426, 0.42, 0.42, 0.43, 0.449, 0.475, 0.501, 0.513, 0.512, 0.499, 0.478, 0.458, 0.444, 0.439, 0.443, 0.457, 0.478, 0.5, 0.516, 0.522, 0.523, 0.533, 0.547, 0.554, 0.548, 0.534, 0.518, 0.509, 0.507, 0.515, 0.503, 0.49, 0.489, 0.496, 0.513, 0.535, 0.532, 0.504, 0.478, 0.462, 0.455, 0.456, 0.462, 0.47, 0.465, 0.445, 0.417, 0.393, 0.378, 0.371, 0.373];

/** Fraction of each copy that crossfades into the next one. */
const OVERLAP = 0.16;

/** POLISH (bonus vista): share of each ring's height it sinks at full vista weight. */
const VISTA_SINK = 0.22;

export function ringHeight(l: RingLayer): number {
  // one copy shows (1 - OVERLAP) of the picture's width
  return (2 * Math.PI * l.radius) / l.copies / ((1 - OVERLAP) * l.aspect);
}

function ringGeometry(l: RingLayer): BufferGeometry {
  const seg = l.copies * 32;
  const h = ringHeight(l);
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  for (let i = 0; i <= seg; i++) {
    const t = i / seg;
    const a = t * Math.PI * 2;
    const x = Math.sin(a) * l.radius, z = -Math.cos(a) * l.radius;
    pos.push(x, 0, z, x, h, z);
    // u counts picture copies (the shader overlaps neighbouring copies)
    uv.push(t * l.copies, 0, t * l.copies, 1);
    if (i < seg) { const k = i * 2; idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3); }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

function ringMaterial(l: RingLayer, tex: Texture, preset: SkyPreset): ShaderMaterial {
  return new ShaderMaterial({
    name: `backdrop-ring-${l.name}`,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    fog: false,
    side: DoubleSide,
    uniforms: {
      map: { value: tex },
      uTime: skyTime,
      uBright: { value: l.brightness },
      uOverlap: { value: OVERLAP },
      uHaze: { value: new Color(preset.haze) },
      uHazeAmt: { value: l.haze },
      uBottom: { value: l.bottomFade },
      uSun: { value: preset.sun },
      uGlow: { value: new Color(preset.glow) },
      uSunWash: { value: preset.disc > 0 ? 0.32 : 0.12 },
      uMistCol: { value: new Color(preset.mistColor) },
      ...fogUniforms(),
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv; varying vec3 vWorld;
      void main() {
        vUv = uv;
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */ `
      uniform sampler2D map;
      uniform float uTime, uBright, uHazeAmt, uBottom, uSunWash, uOverlap;
      uniform vec3 uHaze, uSun, uGlow, uMistCol;
      varying vec2 vUv; varying vec3 vWorld;
      ${NOISE_GLSL}
      ${FOG_GLSL}
      void main() {
        // repeat with an overlap: the last uOverlap of each copy crossfades into the
        // next copy's start, so joins never show (no seam, no mirror symmetry)
        float pw = 1.0 - uOverlap;
        float x = fract(vUv.x) * pw;
        // gradients from the unwrapped coordinate: no mip seam where fract() jumps
        vec2 gx = dFdx(vUv * vec2(pw, 1.0)), gy = dFdy(vUv * vec2(pw, 1.0));
        vec4 t = textureGrad(map, vec2(x, vUv.y), gx, gy);
        if (x < uOverlap) {
          vec4 prev = textureGrad(map, vec2(x + pw, vUv.y), gx, gy);
          float k = smoothstep(0.0, 1.0, x / uOverlap);
          float a = mix(prev.a, t.a, k);
          t.rgb = (mix(prev.rgb * prev.a, t.rgb * t.a, k)) / max(a, 1e-4);
          t.a = a;
        }
        if (t.a < 0.01) discard;
        float v = vUv.y;
        vec3 c = t.rgb * uBright;
        // a touch more contrast: the art was painted hazy, the scene adds its own light grade
        c = max(vec3(0.0), (c - 0.55) * 1.12 + 0.55);
        // aerial perspective: lighter toward the base
        c = mix(c, uHaze, uHazeAmt * (0.6 + 0.4 * (1.0 - v)));
        vec3 dir = normalize(vWorld - cameraPosition);
        c = mix(c, uGlow, pow(max(dot(dir, uSun), 0.0), 5.0) * uSunWash);
        // ground fog: the base melts into drifting mist, then into the fogged floor
        float n = skyFbm(vec2(vUv.x * 7.0 + uTime * 0.012, v * 5.0 - uTime * 0.004), 3);
        float b = 1.0 - smoothstep(0.0, uBottom, v - (n - 0.5) * uBottom * 0.6);
        // what the scene fog shows behind the card's base (the far floor)
        vec3 fogC = mix(uMistCol, uFogColor, 0.5);
        c = mix(c, fogC, smoothstep(0.0, 0.85, b));
        float a = t.a * (1.0 - smoothstep(0.55, 1.0, b));
        if (a < 0.004) discard;
        gl_FragColor = vec4(c, a);
        #include <colorspace_fragment>
      }`,
  });
}

/* ---------------- distant seals on the mid hills ---------------- */

function sealSprite(): CanvasTexture {
  const W = 256, H = 112;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d')!;
  // belly-sliding seal seen from the side, head to the right (+x)
  const body = g.createLinearGradient(0, 18, 0, 96);
  body.addColorStop(0, '#9fe3d9'); body.addColorStop(0.55, '#5fb9b0'); body.addColorStop(1, '#3d8f93');
  g.fillStyle = body;
  g.beginPath();
  g.moveTo(26, 70);
  g.bezierCurveTo(40, 40, 110, 26, 170, 30);
  g.bezierCurveTo(215, 30, 240, 48, 238, 66);
  g.bezierCurveTo(236, 86, 205, 94, 160, 94);
  g.lineTo(60, 92);
  g.bezierCurveTo(44, 92, 30, 84, 26, 70);
  g.fill();
  // tail flukes trailing straight behind
  g.beginPath();
  g.moveTo(34, 74); g.lineTo(4, 58); g.lineTo(14, 76); g.lineTo(2, 92); g.closePath();
  g.fill();
  // cream belly
  g.fillStyle = '#f4ead6';
  g.beginPath();
  g.moveTo(60, 92); g.bezierCurveTo(110, 98, 190, 100, 226, 78);
  g.bezierCurveTo(200, 88, 120, 86, 60, 84);
  g.closePath(); g.fill();
  // flipper, eye, nose
  g.fillStyle = '#3d8f93';
  g.beginPath(); g.ellipse(150, 86, 20, 7, 0.5, 0, Math.PI * 2); g.fill();
  g.fillStyle = '#16303a';
  g.beginPath(); g.arc(214, 52, 5, 0, Math.PI * 2); g.fill();
  g.beginPath(); g.arc(236, 62, 4, 0, Math.PI * 2); g.fill();
  // snow spray behind
  g.fillStyle = 'rgba(255,255,255,0.85)';
  for (let i = 0; i < 18; i++) {
    const x = 10 + Math.random() * 40, y = 84 + Math.random() * 20;
    g.beginPath(); g.arc(x, y, 2 + Math.random() * 4, 0, Math.PI * 2); g.fill();
  }
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

interface SlideState { g: number; dir: number; life: number; grow: number; wait: number }

function skyline(lu: number): number {
  const x = Math.min(0.9999, Math.max(0, lu)) * (MID_SKYLINE.length - 1);
  const i = Math.floor(x), f = x - i;
  return MID_SKYLINE[i]! * (1 - f) + MID_SKYLINE[Math.min(i + 1, MID_SKYLINE.length - 1)]! * f;
}

function DistantSeals({ layer, count }: { layer: RingLayer; count: number }) {
  const mesh = useMemo(() => {
    const geo = new PlaneGeometry(1, 112 / 256);
    const mat = new MeshBasicMaterial({ map: sealSprite(), transparent: true, depthWrite: false, fog: false, side: DoubleSide, alphaTest: 0.02 });
    mat.color.set('#e9eef6');
    mat.name = 'backdrop-seal';
    // a flat sprite: both faces in one draw (two-pass transparent double-side drew it twice and re-derived its program each frame)
    mat.forceSinglePass = true;
    const m = new InstancedMesh(geo, mat, count);
    m.frustumCulled = false;
    m.renderOrder = -6.5;
    return m;
  }, [count]);
  const state = useRef<SlideState[]>([]);
  const dummy = useMemo(() => new Object3D(), []);
  const H = ringHeight(layer);
  const copyW = (2 * Math.PI * layer.radius) / layer.copies;
  const yAt = (gu: number) => {
    const f = gu - Math.floor(gu);
    const x = f * (1 - OVERLAP);
    // inside the overlap the higher of the two crossfading skylines wins
    const top = x < OVERLAP ? Math.min(skyline(x), skyline(x + 1 - OVERLAP)) : skyline(x);
    return (1 - top - 0.035) * H;
  };
  const spawn = (s: SlideState, i: number) => {
    s.g = ((i + Math.random()) / count) * layer.copies;
    const dy = yAt(s.g + 0.004) - yAt(s.g);
    s.dir = dy < 0 ? 1 : -1;
    s.life = 0;
    s.grow = 0;
    s.wait = Math.random() * 3;
  };
  if (state.current.length !== count) {
    state.current = Array.from({ length: count }, (_, i) => { const s = { g: 0, dir: 1, life: 0, grow: 0, wait: 0 }; spawn(s, i); return s; });
  }
  useFrame((_, dt) => {
    const step = Math.min(dt, 0.05);
    state.current.forEach((s, i) => {
      if (s.wait > 0) { s.wait -= step; s.grow = 0; } else {
        const speed = 7 / copyW; // ~7 m/s down the slope
        const y0 = yAt(s.g);
        s.g += s.dir * speed * step;
        const y1 = yAt(s.g);
        s.life += step;
        // stop at the bottom of a slope (or after a while), shrink away and respawn elsewhere
        const done = (y1 > y0 + 0.002 && s.life > 1.5) || s.life > 16;
        s.grow = done ? Math.max(0, s.grow - step * 2.5) : Math.min(1, s.grow + step * 1.5);
        if (done && s.grow <= 0) spawn(s, i);
      }
      const g = s.g;
      const a = (g / layer.copies) * Math.PI * 2;
      const r = layer.radius - 2;
      const y = yAt(g);
      const slope = Math.atan2(yAt(g + s.dir * 0.003) - y, 0.003 * copyW) * s.dir;
      dummy.position.set(Math.sin(a) * r, y + 1.4, -Math.cos(a) * r);
      dummy.rotation.set(0, -a, slope, 'YXZ');
      const len = 7.5 * s.grow;
      dummy.scale.set(len * s.dir, len, 1);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
  });
  return <primitive object={mesh} />;
}

/* ---------------- rings ---------------- */

function Ring({ layer, tex, preset, ext, order, seals }: { layer: RingLayer; tex: Texture; preset: SkyPreset; ext: TrackExtent; order: number; seals: number }) {
  const group = useRef<Group>(null);
  const { geo, mat } = useMemo(() => {
    tex.colorSpace = SRGBColorSpace;
    tex.wrapS = ClampToEdgeWrapping;
    tex.anisotropy = 8;
    tex.needsUpdate = true;
    return { geo: ringGeometry(layer), mat: ringMaterial(layer, tex, preset) };
  }, [layer, tex, preset]);
  const baseY = (layer.baseFrom === 'floor' ? ext.floor : ext.top) + layer.baseOffset;
  useFrame(({ camera }) => {
    const g = group.current;
    if (!g) return;
    // follow part of the camera's movement: the far ring barely shifts, the mid ring shows more parallax
    // POLISH (touch-up, Glacier BONUS vista): the painted rings sink smoothly while the vista weight (the dome's
    // uVista, fx/vista.tsx) is on, so the aurora and the golden sky open up above a lower horizon (eased, no pop)
    const sink = vistaState.w * ringHeight(layer) * VISTA_SINK;
    g.position.set(ext.center.x + (camera.position.x - ext.center.x) * layer.follow, baseY - sink, ext.center.z + (camera.position.z - ext.center.z) * layer.follow);
  });
  return (
    <group ref={group} rotation={[0, (layer.yaw * Math.PI) / 180, 0]}>
      <mesh geometry={geo} material={mat} frustumCulled={false} renderOrder={order} />
      {seals > 0 && <DistantSeals layer={layer} count={seals} />}
    </group>
  );
}

export function BackdropRings({ preset, ext }: { preset: SkyPreset; ext: TrackExtent }) {
  const texs = useLoader(TextureLoader, preset.rings.map((r) => assetUrl(r.url)));
  return (
    <>
      {preset.rings.map((l, i) => (
        <Ring
          key={l.name}
          layer={l}
          tex={texs[i]!}
          preset={preset}
          ext={ext}
          // farthest first; mist bands slot in between (see MistBanks)
          order={-9 + i * 2}
          seals={l.name === 'glacier-mid' ? preset.seals : 0}
        />
      ))}
    </>
  );
}
