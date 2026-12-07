/**
 * Wall shaping for the ice walls (the main downhill fluted columns). The walls'
 * look is in the surface materials (look/surfaces/walls.ts): MAT.canyonIce and
 * MAT.glacier read the `wallFlute` attribute written here.
 */
export { fluteWall, fluteU, FLUTE_CANYON, FLUTE_GLACIER } from './flute';
export type { FluteOptions } from './flute';
export { CANYON_KIT, EdgeKit, edgeKitLayout, EDGE_DIST, EDGE_VISIBLE, EDGE_MODELS, EDGE_FRONT } from './EdgeKit';
export type { EdgeKitOpts, EdgeKitProps, EdgeLayout, EdgeSeg } from './EdgeKit';
export { edgeLook } from './edgeMaterials';
export type { EdgeKind } from './edgeMaterials';
