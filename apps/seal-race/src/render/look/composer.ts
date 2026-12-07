/**
 * The post chain's composer (race and lobby).
 */
import { EffectComposer } from 'postprocessing';

/**
 * EffectComposer whose OUTPUT buffer never multisamples. postprocessing clones the input buffer for the
 * output (same MSAA count) and its `multisampling` setter changes both, but only the RenderPass draws
 * geometry, into the input buffer; every later pass (AO composite, effects, SMAA) writes a full-screen
 * quad, where samples add nothing but memory (a 4x half-float colour + depth: ~95 MB at 1080p) and a
 * resolve per frame. The input buffer keeps the tier's MSAA. The lobby uses it too.
 */
export class LookComposer extends EffectComposer {
  get multisampling(): number {
    return this.inputBuffer.samples;
  }
  set multisampling(value: number) {
    super.multisampling = value;
    const out = this.outputBuffer;
    if (out && out.samples !== 0) { out.samples = 0; out.dispose(); }
  }
}
