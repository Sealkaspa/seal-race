/**
 * The official 3-D Kaspa logo (public/models/kaspa-logo-official.glb: grey
 * disc, black K, 2 units across, facing +Z) in its own small canvas, for the
 * title and loading screens.
 *
 * It sways gently (never more than about 22 degrees, so only the front face
 * is ever seen), with a soft light sweep crossing the face. The canvas only exists while the start
 * screen is up (the start screen unmounts during a race, and R3F then drops
 * the WebGL context), so a race never runs two contexts.
 *
 * The GLB's shapes and colours are kept as they are; only the shading gets a
 * clear-coat finish and the sweep.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import {
  Box3, Color, Group, Mesh, MeshPhysicalMaterial, PMREMGenerator, Vector3,
} from 'three';
import type { BufferGeometry, Material, MeshStandardMaterial, Object3D, WebGLProgramParametersWithUniforms } from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { assetUrl, gltfLoader } from '../render/assets';

/* ---------- loading (once per page) ---------- */

let logoPromise: Promise<Object3D> | null = null;
function loadLogo(): Promise<Object3D> {
  if (!logoPromise) {
    const loader = gltfLoader();
    logoPromise = loader.loadAsync(assetUrl('models/kaspa-logo-official.glb')).then((g) => g.scene);
    logoPromise.catch(() => { logoPromise = null; });
  }
  return logoPromise;
}

/* ---------- light sweep ---------- */

/** Shared sweep uniforms: the band's position across the face and its strength. */
const sweep = { uSweep: { value: -9 }, uSweepGain: { value: 1 } };

/**
 * Clear-coated copy of a GLB material, keeping its colour, plus the sweep:
 * a soft diagonal band of light (in the logo's own space, so it stays on the
 * face while the logo turns) added on top of the lit colour.
 */
function finish(src: Material, kind: 'disc' | 'k'): MeshPhysicalMaterial {
  const base = src as MeshStandardMaterial;
  const m = new MeshPhysicalMaterial({
    color: base.color ? base.color.clone() : new Color(kind === 'k' ? 0x050505 : 0xe0e0e0),
    roughness: kind === 'k' ? 0.34 : 0.38,
    metalness: 0,
    clearcoat: kind === 'k' ? 0.5 : 1,
    clearcoatRoughness: kind === 'k' ? 0.06 : 0.12,
    envMapIntensity: kind === 'k' ? 0.45 : 0.55,
  });
  // the K gets no sweep: it stays solid black, exactly as drawn
  const gain = kind === 'k' ? 0 : 0.8;
  m.onBeforeCompile = (p: WebGLProgramParametersWithUniforms) => {
    p.uniforms.uSweep = sweep.uSweep;
    p.uniforms.uSweepGain = sweep.uSweepGain;
    p.vertexShader = p.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vLocal;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvLocal = position;');
    p.fragmentShader = p.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vLocal;\nuniform float uSweep;\nuniform float uSweepGain;')
      .replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>
        {
          ${kind === 'disc' ? '// soft falloff toward the rim and a lighter upper left, so the flat face has form\n          float r2 = dot(vLocal.xy, vLocal.xy);\n          gl_FragColor.rgb *= (1.0 - 0.2 * smoothstep(0.2, 1.0, r2)) * (0.93 + 0.1 * dot(normalize(vLocal.xy + 1e-4), vec2(-0.6, 0.8)) * sqrt(r2));' : ''}
          float d = dot(vLocal.xy, normalize(vec2(1.0, 0.62)));
          float x = (d - uSweep) / 0.2;
          float band = exp(-x * x) + 0.35 * exp(-pow((d - uSweep + 0.42) / 0.08, 2.0));
          // brighter where the face turns toward the viewer
          float facing = pow(clamp(dot(normalize(normal), normalize(vViewPosition)), 0.0, 1.0), 0.6);
          gl_FragColor.rgb += vec3(1.0, 0.97, 0.9) * band * facing * ${gain.toFixed(2)} * uSweepGain;
          // a cool teal rim where the surface turns away (reads as ice light on the edge)
          float rim = pow(1.0 - facing, 2.2);
          gl_FragColor.rgb += vec3(0.42, 0.95, 0.88) * rim * ${(kind === 'k' ? 0.12 : 0.32).toFixed(2)};
        }`,
      );
  };
  m.customProgramCacheKey = () => `kaspa-logo-sweep-${kind}`;
  return m;
}

/* ---------- scene ---------- */

function Environment() {
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  useEffect(() => {
    const pm = new PMREMGenerator(gl);
    const room = new RoomEnvironment();
    const env = pm.fromScene(room, 0.04).texture;
    room.dispose();
    scene.environment = env;
    return () => { scene.environment = null; env.dispose(); pm.dispose(); };
  }, [gl, scene]);
  return null;
}

/** Largest sway angle, radians (about 22 degrees). */
const SWAY_MAX = 0.38;
/** Seconds between light sweeps, and how long one takes to cross. */
const SWEEP_EVERY = 4.5;
const SWEEP_TIME = 1.5;

function Logo({ onReady }: { onReady?: (() => void) | undefined }) {
  const [model, setModel] = useState<Group | null>(null);
  const spin = useRef<Group>(null);

  useEffect(() => {
    let alive = true;
    const made: Material[] = [];
    const geos: BufferGeometry[] = [];
    loadLogo().then((root) => {
      if (!alive) return;
      const g = root.clone(true) as Group;
      g.traverse((o) => {
        if (!(o instanceof Mesh)) return;
        // this canvas's own copy of the geometry: each WebGL context registers its buffers and a dispose
        // listener on the geometries it draws, so a geometry shared with the page-wide cache kept every
        // earlier logo context alive, with its canvas and the screen around it (~230 DOM nodes per visit)
        o.geometry = (o.geometry as BufferGeometry).clone();
        geos.push(o.geometry as BufferGeometry);
        const src = Array.isArray(o.material) ? o.material[0] : o.material;
        // the K is the dark material; the disc the light one
        const dark = ((src as MeshStandardMaterial).color?.r ?? 1) < 0.2 || /(^|_)k$/i.test(src?.name ?? '');
        const mat = finish(src as Material, dark ? 'k' : 'disc');
        made.push(mat);
        o.material = mat;
      });
      // centre the disc on the origin (the node carries a small offset)
      g.updateMatrixWorld(true);
      const c = new Box3().setFromObject(g).getCenter(new Vector3());
      g.position.sub(c);
      setModel(g);
      onReady?.();
    }).catch((e) => console.warn('kaspa logo: GLB failed to load', e));
    return () => { alive = false; made.forEach((m) => m.dispose()); geos.forEach((x) => x.dispose()); };
  }, [onReady]);

  useFrame(({ clock }) => {
    const t = clock.elapsedTime;
    const g = spin.current;
    if (g) {
      // gentle sway only, at most about 22 degrees either way: the face (and the
      // K the right way round) is always toward the viewer, the back never shows
      g.rotation.y = Math.max(-SWAY_MAX, Math.min(SWAY_MAX, Math.sin(t * 0.5) * 0.3 + Math.sin(t * 0.23 + 2) * 0.08));
      g.rotation.x = Math.sin(t * 0.41 + 1) * 0.06;
      g.position.y = Math.sin(t * 0.9) * 0.04;
    }
    const sc = t % SWEEP_EVERY;
    sweep.uSweep.value = sc < SWEEP_TIME ? -1.9 + (sc / SWEEP_TIME) * 3.8 : -9;
  });

  return (
    <group ref={spin}>
      {model && <primitive object={model} />}
    </group>
  );
}

/** A teal rim light that circles behind the logo, so its edge catches a glow as it turns. */
function RimLight() {
  const ref = useRef<Group>(null);
  useFrame(({ clock }) => { if (ref.current) ref.current.rotation.z = clock.elapsedTime * 0.5; });
  return (
    <group ref={ref}>
      <pointLight position={[2.4, 0.6, -1.6]} intensity={30} distance={8} color="#7ff5e6" />
    </group>
  );
}

export function KaspaLogo3D({ className, onReady }: { className?: string; onReady?: (() => void) | undefined }) {
  const camera = useMemo(() => ({ fov: 26, position: [0, 0, 5.6] as [number, number, number] }), []);
  return (
    <div className={`logo3d ${className ?? ''}`} aria-label="Kaspa logo" role="img">
      <Canvas
        camera={camera}
        dpr={[1, 2]}
        gl={{ alpha: true, antialias: true, powerPreference: 'low-power' }}
        style={{ pointerEvents: 'none' }}
      >
        <Environment />
        <ambientLight intensity={0.08} />
        <directionalLight position={[-3, 3.2, 3.2]} intensity={2.1} color="#fff1dc" />
        <directionalLight position={[3.5, -1.5, 1.5]} intensity={0.7} color="#9fe6ff" />
        <RimLight />
        <Logo onReady={onReady} />
      </Canvas>
    </div>
  );
}
