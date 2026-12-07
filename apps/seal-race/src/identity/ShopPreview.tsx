/**
 * Shop: a turning 3-D seal wearing the colour being looked at. Its own small canvas, alive only
 * while the Shop page is open (the lobby's canvas is paused under the page, so the GPU is free for it).
 */
import { useEffect, useMemo, useRef } from 'react';
import type { MutableRefObject } from 'react';
import { Canvas, useFrame } from '@react-three/fiber';
import { ACESFilmicToneMapping } from 'three';
import type { Group } from 'three';
import { createSeal, SEAL_HEIGHT, useSealAsset } from '../render/seal/rig';
import { wearOnSeal } from '../render/seal/cosmetics';
import { useLookQuality } from '../render/look/quality';

function PreviewSeal({ hex, head, neck, face, body, drag }: { hex: string | null; head: string; neck: string; face: string; body: string; drag: MutableRefObject<{ yaw: number; at: number }> }) {
  const asset = useSealAsset();
  const closeOk = useLookQuality().closeModels;
  const seal = useMemo(() => (asset ? createSeal(asset) : null), [asset]);
  useEffect(() => () => seal?.dispose(), [seal]);
  useEffect(() => { if (seal && closeOk) seal.setClose(true); }, [seal, closeOk]);
  useEffect(() => { seal?.setTint(hex); }, [seal, hex]);
  const wear = useRef({ head, neck, face, body });
  wear.current = { head, neck, face, body };
  const spin = useRef<Group>(null);
  useFrame((st, dt) => {
    if (!seal || !spin.current) return;
    const t = st.clock.elapsedTime;
    // a slow sway; a drag turns the seal and the sway resumes from there after 2.5 s
    const d = drag.current;
    const idle = Math.min(1, Math.max(0, (performance.now() - d.at - 2500) / 1500));
    spin.current.rotation.y = d.yaw + Math.sin(t * 0.45) * 0.7 * idle;
    spin.current.position.y = Math.sin(t * 1.6) * 0.02;
    seal.updatePose(Math.min(dt, 0.1));
    wearOnSeal(seal, wear.current); // every frame: items that arrive later, and pose swaps
  });
  if (!seal) return null;
  return <group ref={spin}><primitive object={seal.group} /></group>;
}

/** A lobby pod under the seal: a glowing disc with teal and gold rings. */
function Pod() {
  return (
    <group position-y={-0.02}>
      <mesh position-y={-0.09}>
        <cylinderGeometry args={[0.85, 0.92, 0.14, 64]} />
        <meshStandardMaterial color="#d9eef5" roughness={0.6} />
      </mesh>
      <mesh rotation-x={-Math.PI / 2} position-y={0.001}>
        <ringGeometry args={[0.76, 0.82, 72]} />
        <meshBasicMaterial color="#ffc56b" toneMapped={false} />
      </mesh>
      <mesh rotation-x={-Math.PI / 2} position-y={0.002}>
        <ringGeometry args={[0.55, 0.59, 72]} />
        <meshBasicMaterial color="#7ff0e0" toneMapped={false} />
      </mesh>
    </group>
  );
}

export function ShopPreview({ hex, head, neck, face, body, label }: { hex: string | null; head: string; neck: string; face: string; body: string; label: string }) {
  const drag = useRef({ yaw: 0, at: -1e9 });
  const down = useRef<number | null>(null);
  return (
    <div
      className="id-preview"
      onPointerDown={(e) => { down.current = e.clientX; (e.target as Element).setPointerCapture?.(e.pointerId); }}
      onPointerMove={(e) => { if (down.current === null) return; drag.current.yaw += (e.clientX - down.current) * 0.012; drag.current.at = performance.now(); down.current = e.clientX; }}
      onPointerUp={() => { down.current = null; }}
      onPointerCancel={() => { down.current = null; }}
    >
      <Canvas
        className="id-preview-canvas"
        dpr={[1, 1.5]}
        camera={{ fov: 26, near: 0.1, far: 50, position: [0, SEAL_HEIGHT * 1.1, 7.2] }}
        gl={{ antialias: true, alpha: true, toneMapping: ACESFilmicToneMapping, toneMappingExposure: 1.1 }}
        onCreated={({ camera }) => camera.lookAt(0, SEAL_HEIGHT * 0.52, 0)}
      >
        <hemisphereLight args={['#fff1e6', '#5a4a8a', 1.15]} />
        <directionalLight position={[2.5, 4, 3]} intensity={2.3} color="#fff4ea" />
        <directionalLight position={[-3, 2, -2.5]} intensity={1.2} color="#9ff7ea" />
        <PreviewSeal hex={hex} head={head} neck={neck} face={face} body={body} drag={drag} />
        <Pod />
      </Canvas>
      {label && <div className="id-preview-label">{label}</div>}
    </div>
  );
}
