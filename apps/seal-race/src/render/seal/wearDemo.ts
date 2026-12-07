/**
 * Test hook `?wear=demo` (like `?skins=1`): every seat without a loadout of its own (offline seats, bots) wears shop
 * items, a different set per seat, so one race shows every item on racing seals: each head, neck and face item, the
 * goggles alone and under a hat, the Sutton Package (fedora + round glasses) and the colour skins. Looks only: a
 * loadout never reaches the simulation.
 */
import type { Loadout } from '@kasseal/seal-race-net';

export const WEAR_DEMO = typeof location !== 'undefined' && /[?&]wear=demo\b/.test(location.search);

const DEMO: Partial<Loadout>[] = [
  { head: 'crown', neck: 'scarf', face: 'goggles' },
  { head: 'beanie', neck: 'scarf', bodyColor: 'gilded' },
  { head: 'crown', neck: 'kaspa-chain', face: 'glasses', bodyColor: 'galaxy' },
  { head: 'fedora', face: 'glasses' },
  { face: 'goggles', neck: 'kaspa-chain' },
  { head: 'beanie', face: 'goggles', bodyColor: 'coral' },
  { head: 'fedora', neck: 'scarf', face: 'glasses', bodyColor: 'gilded' },
  { face: 'glasses', bodyColor: 'violet' },
  { head: 'crown', face: 'goggles', bodyColor: 'galaxy' },
  { head: 'beanie', neck: 'kaspa-chain', bodyColor: 'midnight' },
];

/** The demo loadout for a seat (WEAR_DEMO only), else null. */
export function demoLoadout(seat: number): Loadout | null {
  if (!WEAR_DEMO) return null;
  return { bodyColor: 'teal', head: 'none', neck: 'none', body: 'none', face: 'none', trail: 'teal', emote: 'wave', ...DEMO[seat % DEMO.length] };
}
