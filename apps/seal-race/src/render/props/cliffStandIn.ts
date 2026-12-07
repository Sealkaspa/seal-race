/** Stand-in for a missing glacier cliff GLB: a pale block of the model's proportions (1 unit wide, base on y = 0). */
import { BoxGeometry, MeshStandardMaterial } from 'three';
import type { PropPart } from './types';

export function unitCliff(h: number, d: number): () => PropPart[] {
  return () => [{ name: 'cliff', geometry: new BoxGeometry(1, h, d).translate(0, h / 2, 0), material: new MeshStandardMaterial({ color: '#dceef6', roughness: 0.6 }) }];
}
