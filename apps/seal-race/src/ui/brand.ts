/**
 * Brand assets per track, in one place. The Kaspa K is never redrawn: every
 * logo here is one of the files, only resized.
 *  - Glacier Run: the glacier-ice logo (gold rim, ice disc, snow cap).
 *  - Ice Canyon: the mint logo.
 *  - Small neutral UI (menu, loading line): the official grey logo.
 */
import type { TrackId } from '../store';
import { SEATS } from '../game/sim';
import { assetUrl } from '../render/assets';


export const OFFICIAL_LOGO = assetUrl('brand/kaspa-logo-official.png');
export const OFFICIAL_LOGO_GLB = assetUrl('models/kaspa-logo-official.glb');

export interface TrackBrand {
  name: string;
  /** Logo shown on this track's cards, HUD and results. */
  logo: string;
  /** Key-art crop for the track card (2:1). */
  art: string;
  /** One-line pitch on the card. */
  blurb: string;
  /** A short tag beside the length in the lobby's track picker. */
  tag: string;
  facts: string[];
}

export const TRACK_BRAND: Record<TrackId, TrackBrand> = {
  'glacier-run': {
    name: 'Glacier Run',
    logo: assetUrl('brand/kaspa-logo-glacier-ice.webp'),
    art: assetUrl('ui/glacier-run-card.webp'),
    blurb: 'Downhill, hairpin, river fish and the ice tunnel',
    tag: 'Ice tunnel',
    facts: [`${SEATS} seals`, '~30 s', '5 lanes'],
  },
  'ice-canyon': {
    name: 'Ice Canyon',
    logo: assetUrl('brand/kaspa-logo.webp'),
    art: assetUrl('ui/ice-canyon-card.webp'),
    blurb: 'Zigzags, dive holes and a frozen waterfall',
    tag: 'Dive shortcut',
    facts: ['Dive shortcut', 'Waterfall', '5 lanes'],
  },
};

export function trackBrand(id: TrackId): TrackBrand {
  return TRACK_BRAND[id] ?? TRACK_BRAND['glacier-run'];
}
