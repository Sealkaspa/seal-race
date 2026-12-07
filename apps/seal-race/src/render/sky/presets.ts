/**
 * Per-track sky presets: sky gradient, sun, clouds, aurora, the painted
 * backdrop rings (the PNGs, converted to WebP in public/backdrop),
 * mist banks and weather. Keyed by track id ('glacier-run' | 'ice-canyon').
 *
 * Glacier Run: bright sunny day, low gold sun at the upper right of the
 * main downhill, thin wispy clouds, a faint daytime aurora, layered mountains.
 * Ice Canyon: cooler and paler, a high hidden sun, more mist and
 * heavier snow; ice spires and cliffs rising beyond the canyon rims.
 */
import { Vector3 } from 'three';

export type SkyTrack = 'glacier' | 'canyon';

/** Sun of the Glacier sky: low, upper right of the main downhill. */
export const GLACIER_SUN = new Vector3(0.42, 0.075, -1).normalize();
/** Canyon light comes from high up (the look rig's canyon sun). */
export const CANYON_SUN = new Vector3(-0.32, 1, -0.28).normalize();

export interface RingLayer {
  name: string;
  url: string;
  /** Ring radius around the camera, metres. */
  radius: number;
  /** Copies of the picture round the full circle (neighbours crossfade at the joins). */
  copies: number;
  /** Picture aspect (width / height). */
  aspect: number;
  /** How much of the camera's horizontal movement the ring follows (1 = none of the parallax). */
  follow: number;
  /** Card bottom: 'floor' = the track's valley floor, 'top' = the highest track point; plus offset (m). */
  baseFrom: 'floor' | 'top';
  baseOffset: number;
  /** Aerial-perspective haze toward the horizon colour (0..1). */
  haze: number;
  /** Bottom fraction of the card that melts into the ground fog. */
  bottomFade: number;
  /** Multiplier on the picture (art was graded for display, the scene runs before tone mapping). */
  brightness: number;
  /** Turn of the whole ring (degrees), to put a picture's best part where the camera looks. */
  yaw: number;
}

export interface MistBand {
  radius: number;
  /** Band bottom relative to the floor ('floor') or the top of the track ('top'), metres. */
  from: 'floor' | 'top';
  y: number;
  height: number;
  opacity: number;
  /** Drift speed (m/s along the ring). */
  drift: number;
}

export interface SkyPreset {
  sun: Vector3;
  zenith: string;
  horizon: string;
  /** Pale band hugging the horizon (lavender in the key art). */
  band: string;
  bandAmt: number;
  /** Warm glow round the sun. */
  glow: string;
  glowAmt: number;
  /** HDR sun disc strength (0 = hidden). */
  disc: number;
  cloudLit: string;
  cloudShade: string;
  /** 0 = clear, 1 = overcast. */
  cloudCover: number;
  cloudOpacity: number;
  cloudSpeed: number;
  aurora: number;
  auroraA: string;
  auroraB: string;
  /** Colour the backdrop rings haze into. */
  haze: string;
  rings: RingLayer[];
  mistColor: string;
  mist: MistBand[];
  snow: { fall: number; wind: [number, number]; opacity: number; density: number };
  birds: number;
  /** Distant seals sliding on the mid ring's slopes. */
  seals: number;
}

export const SKY_PRESETS: Record<SkyTrack, SkyPreset> = {
  glacier: {
    sun: GLACIER_SUN,
    zenith: '#5f93d6',
    // golden hour (graphics pass): a warmer horizon and a bigger sun glow
    horizon: '#f6dcc4',
    band: '#f2dcec',
    bandAmt: 0.35,
    glow: '#ffc47a',
    glowAmt: 1.15,
    disc: 16,
    cloudLit: '#fff4e6',
    cloudShade: '#b9c4e4',
    cloudCover: 0.5,
    cloudOpacity: 0.78,
    cloudSpeed: 1,
    aurora: 0.32,
    auroraA: '#5ff2c8',
    auroraB: '#8f7cff',
    haze: '#e9e9f2',
    rings: [
      // far ring: big peaks, most haze, slowest parallax
      { name: 'glacier-far', url: '/backdrop/glacier-far.webp', radius: 820, copies: 6, aspect: 1442 / 607, follow: 0.9, baseFrom: 'floor', baseOffset: 0, haze: 0.1, bottomFade: 0.34, brightness: 1.12, yaw: -32 },
      // mid ring: hills, pine forests and glowing ice ledges; sharper, faster parallax
      { name: 'glacier-mid', url: '/backdrop/glacier-mid.webp', radius: 310, copies: 6, aspect: 2576 / 1093, follow: 0.72, baseFrom: 'floor', baseOffset: -4, haze: 0.04, bottomFade: 0.3, brightness: 1.08, yaw: 12 },
    ],
    mistColor: '#efe4dc',
    mist: [
      { radius: 240, from: 'floor', y: -6, height: 46, opacity: 0.34, drift: 2.2 },
      { radius: 520, from: 'floor', y: 0, height: 80, opacity: 0.36, drift: -1.6 },
      { radius: 160, from: 'floor', y: -4, height: 30, opacity: 0.22, drift: 3 },
      { radius: 700, from: 'floor', y: 40, height: 60, opacity: 0.18, drift: 1.1 },
    ],
    snow: { fall: 0.9, wind: [0.9, 0.35], opacity: 0.75, density: 0.55 },
    birds: 1,
    seals: 9,
  },
  canyon: {
    sun: CANYON_SUN,
    zenith: '#9ccbe6',
    horizon: '#e4f2f8',
    band: '#d8eef7',
    bandAmt: 0.4,
    glow: '#eafcff',
    glowAmt: 0.55,
    disc: 0,
    cloudLit: '#f4fbff',
    cloudShade: '#a9c7dc',
    cloudCover: 0.62,
    cloudOpacity: 0.7,
    cloudSpeed: 0.7,
    aurora: 0.12,
    auroraA: '#6ff6e2',
    auroraB: '#7aa8ff',
    haze: '#cfe6f2',
    rings: [
      { name: 'canyon-far', url: '/backdrop/canyon-far.webp', radius: 640, copies: 6, aspect: 2576 / 1093, follow: 0.88, baseFrom: 'top', baseOffset: -95, haze: 0.16, bottomFade: 0.42, brightness: 1.05, yaw: 0 },
    ],
    mistColor: '#cfe7f3',
    mist: [
      { radius: 300, from: 'top', y: -30, height: 60, opacity: 0.4, drift: 2.5 },
      { radius: 520, from: 'top', y: -40, height: 100, opacity: 0.42, drift: -1.8 },
      { radius: 200, from: 'top', y: 10, height: 34, opacity: 0.25, drift: 3.2 },
      { radius: 600, from: 'top', y: 60, height: 80, opacity: 0.2, drift: 1.2 },
    ],
    snow: { fall: 1.1, wind: [0.5, 0.8], opacity: 0.9, density: 1 },
    birds: 0.4,
    seals: 0,
  },
};


/** Track id or display name → sky preset key. */
export function skyTrackOf(trackIdOrName: string | undefined): SkyTrack {
  return /canyon/i.test(trackIdOrName ?? '') ? 'canyon' : 'glacier';
}
