/**
 * Bakes sound recipes off the main thread: renders each requested sound
 * (every variant) and posts the samples back as transferable arrays, so the
 * game never pays for synthesis on a frame.
 */
import { isStereo } from './dsp.ts';
import { bakeRateFor, renderSound, soundDef } from './sounds.ts';
import { caveImpulse } from './impulse.ts';

export interface BakeJob { ids: string[]; sr: number }
export interface BakeReply { id: string; sr: number; chans: Float32Array[][]; ms: number; error?: string }

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<BakeJob>) => void) | null;
  postMessage(msg: BakeReply, transfer: Transferable[]): void;
};

scope.onmessage = (e) => {
  const { ids, sr: base } = e.data;
  for (const id of ids) {
    const t0 = performance.now();
    const sr = id === 'ir-cave' ? base : bakeRateFor(id, base);
    try {
      const chans: Float32Array[][] = [];
      if (id === 'ir-cave') {
        const ir = caveImpulse(sr);
        chans.push([ir.L, ir.R]);
      } else {
        const def = soundDef(id);
        if (!def) throw new Error('unknown');
        for (let v = 0; v < def.variants; v++) {
          const x = renderSound(id, v, sr);
          chans.push(isStereo(x) ? [x.L, x.R] : [x]);
        }
      }
      const transfer: Transferable[] = [];
      for (const c of chans) for (const a of c) transfer.push(a.buffer);
      scope.postMessage({ id, sr, chans, ms: performance.now() - t0 }, transfer);
    } catch (err) {
      scope.postMessage({ id, sr, chans: [], ms: 0, error: String(err) }, []);
    }
  }
};
