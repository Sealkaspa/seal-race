/**
 * Static props: three composes every auto-updating object's matrix from its position, rotation and scale on every
 * frame (most of the race scene's ~600 objects, almost all of which never move). For a prop group placed once and
 * never moved, the matrices are composed here once and the per-frame compose is switched off.
 *
 * Only for objects that never move: anything added to the group later keeps auto-updating, and `keep` leaves a
 * moving part (and everything under it) as it was. World matrices still follow the parents every frame.
 */
import type { Object3D } from 'three';

export function freezeStatic<T extends Object3D>(root: T, keep?: (o: Object3D) => boolean): T {
  const walk = (o: Object3D) => {
    if (keep?.(o)) return;
    // an object that already sets its matrix by hand keeps it (updateMatrix would overwrite it)
    if (o.matrixAutoUpdate) {
      o.updateMatrix();
      o.matrixAutoUpdate = false;
    }
    for (const c of o.children) walk(c);
  };
  walk(root);
  return root;
}
