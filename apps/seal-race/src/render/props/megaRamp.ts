/**
 * The mega ramp (the model for trick combos). The model is 1 unit
 * long along Z, its run-up from z = -1 to the lip at z = 0, unitW wide and unitH high; the game draws it len long,
 * w wide and lip high with the lip on the item's s (Items.tsx). `megaRampTop` is its riding surface (the centre ice
 * strip, measured from the model in 20 slices along its length) so a seal's belly rides it up to the lip.
 */
export const MEGA_RAMP = { len: 12, w: 4, lip: 2.2, unitW: 0.444, unitH: 0.457 } as const;

/** Width (m) of a mega ramp over `lanes` lanes: 4 m over the usual two. */
export function megaRampWidth(lanes: number, laneW: number): number {
  return lanes > 2 ? lanes * laneW + 0.6 : MEGA_RAMP.w;
}

/** Centre strip height (model units) at z = -1 + (i + 0.5) / 20, i = 0..19. */
const STRIP = [0.043, 0.047, 0.047, 0.047, 0.049, 0.052, 0.055, 0.058, 0.061, 0.07, 0.078, 0.096, 0.115, 0.144, 0.178, 0.222, 0.272, 0.334, 0.42, 0.457];

/** Riding height (m) at d metres from the lip (d in [-len, 0]); 0 outside. */
export function megaRampTop(d: number): number {
  if (d < -MEGA_RAMP.len || d > 0) return 0;
  const x = ((d + MEGA_RAMP.len) / MEGA_RAMP.len) * 20 - 0.5;
  const i = Math.max(0, Math.min(18, Math.floor(x)));
  const k = Math.max(0, Math.min(1, x - i));
  return (STRIP[i]! + (STRIP[i + 1]! - STRIP[i]!) * k) * (MEGA_RAMP.lip / MEGA_RAMP.unitH);
}
