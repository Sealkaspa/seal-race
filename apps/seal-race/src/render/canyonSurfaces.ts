/**
 * The materials the Ice Canyon environment draws with, in one place, so the
 * SURFACES library drops in by name: canyon ice walls, the frozen lake, the
 * dive tunnel glass and floor, and the underwater ice spires. Built once.
 */
import { Color, DoubleSide, MeshStandardMaterial } from 'three';
import type { Material } from 'three';
import { MAT, variant } from './look/materials';

export interface CanyonSurfaces {
  /** Canyon walls, cliffs, roofs, pillars (vertex-coloured strata). */
  wall: Material;
  /** Frozen lake / pool surface (seen from above and from under the water). */
  lake: Material;
  /** Dive tunnel shell: clear glassy ice. */
  tubeGlass: Material;
  /** Dive tunnel floor. */
  tubeFloor: Material;
  /** Ice spires on the lake bed (vertex-coloured). */
  spire: Material;
  /** The snow strip (road, berms, shoulders). */
  snow: Material;
}

let cached: CanyonSurfaces | null = null;

export function canyonSurfaces(): CanyonSurfaces {
  if (cached) return cached;
  const glass = new MeshStandardMaterial({
    color: new Color('#a8eef4'), transparent: true, opacity: 0.16, roughness: 0.08, metalness: 0.1,
    side: DoubleSide, depthWrite: false, emissive: new Color('#2aa6b8'), emissiveIntensity: 0.18,
  });
  glass.name = 'canyon/tube-glass';
  cached = {
    // SURFACES: Canyon_IceWall triplanar with pulsing teal cracks; my vertex colours add the strata bands
    wall: variant(MAT.canyonIce, { vertexColors: true, side: 'double' }),
    // SURFACES: Frozen_River_Ice with the drifting deep layer
    lake: variant(MAT.riverIce, { side: 'double' }),
    tubeGlass: glass,
    // the same snow floor as Glacier Run: old belly grooves on the racing lines and ice patches (SF_ROAD)
    snow: variant(MAT.snow, { vertexColors: true, side: 'double', road: true }),
    tubeFloor: variant(MAT.riverIce, { color: '#d8fbff' }),
    spire: variant(MAT.canyonIce, { vertexColors: true }),
  };
  return cached;
}
