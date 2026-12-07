/**
 * The mix: bus levels, music instrument levels, ducking and limits, shared
 * by the game engine (engine.ts) and the preview renderer, so the preview
 * files are balanced like the game.
 */
import type { Family } from './music.ts';

/** Bus faders (linear), before the player's volume sliders. */
export const BUS_LEVEL = { sfx: 0.85, amb: 0.6, ui: 0.7, music: 0.5 } as const;

/** Music: per-family level (the composer's velocities ride on top). */
export const FAMILY_GAIN: Record<Family, number> = {
  bell: 0.55, pluck: 0.6, bass: 0.7, pad: 0.4, brass: 0.45, kick: 0.65, clap: 0.38, hat: 0.22, shaker: 0.3,
};

/** Ducking targets (linear gain on the music bus) and timing. */
export const DUCK = {
  /** Finish, GO horn, podium. */
  big: 0.35,
  /** Boost start, slingshot, revenge. */
  small: 0.7,
  attack: 0.03,
  release: 0.6,
} as const;

/** Sample rate the sounds are baked at (Web Audio resamples on playback). */
export const BAKE_RATE = 32000;
export const BAKE_RATE_LOW = 22050;

/** Voice limits (one-shots; loops are separate and few). */
export const VOICES = { low: 14, normal: 28 } as const;
/** Music notes alive at once. */
export const MUSIC_VOICES = { low: 10, normal: 20 } as const;

/** Remote seal sounds: inverse distance model and cut-off, metres. */
export const SPATIAL = { ref: 6, rolloff: 1, max: 55, dopplerMax: 0.06, dopplerScale: 2.5 } as const;

/** Per-song trim so the lobby, race and podium sit at the same loudness. */
export const SONG_GAIN = { lobby: 1, race: 0.62, podium: 0.9 } as const;
