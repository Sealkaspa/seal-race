/**
 * Boost aura: an additive fresnel shell, clear in the middle and glowing at
 * the rim, so the seal inside stays solid and saturated (a flat translucent
 * sphere over the seal washed it out).
 */
import { AdditiveBlending, MeshBasicMaterial } from 'three';

/**
 * The shell's fresnel. The base is clamped: where the shell faces the camera head-on, |dot| of the two
 * interpolated unit vectors lands a hair over 1 and pow() of a negative base is NaN. Drawn additively, that NaN
 * went into the HDR scene buffer and the bloom spread it into black blocks across the screen whenever a seal
 * boosted (test/nanGuard.test.ts).
 */
export const AURA_FRESNEL = 'float auraF = pow(clamp(1.0 - abs(dot(normalize(vAuraN), normalize(vAuraV))), 0.0, 1.0), 2.6);';

export function auraMaterial(): MeshBasicMaterial {
  const m = new MeshBasicMaterial({ color: '#2fe3cc', transparent: true, opacity: 0.9, depthWrite: false, blending: AdditiveBlending });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vAuraN;\nvarying vec3 vAuraV;')
      .replace('#include <project_vertex>', `#include <project_vertex>
        vec3 an = normal;
        #ifdef USE_INSTANCING
          an = mat3(instanceMatrix) * an;
        #endif
        vAuraN = normalize(normalMatrix * an);
        vAuraV = -mvPosition.xyz;`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vAuraN;\nvarying vec3 vAuraV;')
      .replace('#include <opaque_fragment>', `${AURA_FRESNEL}
        outgoingLight *= auraF; diffuseColor.a *= auraF;
        #include <opaque_fragment>`);
  };
  m.customProgramCacheKey = () => 'seal-aura-fresnel';
  return m;
}
