/**
 * Old entry point for sounds, kept so existing calls keep working. The audio
 * now lives in src/audio (engine, baked sounds, music, race glue); every race
 * event already has its sound in `<RaceAudio />`, so new code should not call
 * these for sim events (it would double them). Use `playSound` from
 * '../audio' for anything new.
 */
import { engine } from '../audio/engine';
import '../audio';

export const sfx = {
  fish: (): void => { engine.play('fish'); },
  rareFish: (): void => { engine.play('teal-fish'); },
  countdown: (): void => { engine.play('beep'); },
  go: (): void => { engine.play('go'); },
  trainLink: (): void => { engine.play('link'); },
  slingshot: (): void => { engine.play('sling'); },
  boost: (): void => { engine.play('boost-start'); },
  bump: (): void => { engine.play('thud'); engine.play('squeak'); },
  faceplant: (): void => { engine.play('faceplant'); },
  iceShatter: (gain = 1): void => { engine.play('ice-shatter', { gain }); },
  snowballHit: (gain = 1): void => { engine.play('snow-whump', { gain }); },
  finish: (win: boolean): void => { engine.play('fanfare', { variant: win ? 1 : 0, exact: true }); engine.play('cheer'); },
};

/** No-ops now: the tunnel wind and room are driven by `<RaceAudio />`. */
export function setTunnelWind(_amount: number, _speed = 0): void { /* handled by RaceAudio */ }
export function stopTunnelWind(): void { /* handled by RaceAudio */ }
