/**
 * The Glacier BONUS vista (60-70 s): while LOOK's 'bonus' light zone is active, the sky dome's aurora
 * curtains come down into view and strengthen (SKY's dome `uVista`, marked POLISH) and a golden-hour
 * glow spreads along the horizon, eased by the zone's weight, so the stretch reads as
 * the scenic moment (with the zone's grade lift and the camera's slight widen). No new draws: it only
 * moves two uniforms of SKY's dome, found once by its material name.
 */
import { useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import type { IUniform, Mesh, ShaderMaterial } from 'three';
import { lookZone } from '../look/Lighting';

/** The eased vista weight (0..1), shared with SKY's backdrop rings (they sink while it is on). */
export const vistaState = { w: 0 };

export function BonusVista() {
  const scene = useThree((s) => s.scene);
  const st = useMemo(() => ({ mat: null as ShaderMaterial | null, base: { aurora: 0, glow: 0 }, w: 0, tries: 0 }), []);
  useFrame((_, dt) => {
    if (!st.mat && st.tries++ % 60 === 0) {
      scene.traverse((o) => {
        const m = (o as Mesh).material as ShaderMaterial | undefined;
        if (!st.mat && m && !Array.isArray(m) && m.name === 'sky-dome' && m.uniforms?.uAurora) {
          st.mat = m;
          st.base.aurora = m.uniforms.uAurora!.value as number;
          st.base.glow = m.uniforms.uGlowAmt!.value as number;
        }
      });
    }
    if (!st.mat) return;
    const target = lookZone.name === 'bonus' ? lookZone.weight : 0;
    st.w += (target - st.w) * (1 - Math.exp(-1.5 * Math.min(dt, 0.1)));
    const u = st.mat.uniforms as Record<string, IUniform<number>>;
    u.uAurora!.value = st.base.aurora + 2.6 * st.w;
    u.uGlowAmt!.value = st.base.glow + 0.9 * st.w;
    if (u.uVista) u.uVista.value = st.w;
    vistaState.w = st.w;
  });
  return null;
}
