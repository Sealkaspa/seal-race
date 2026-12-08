/**
 * The post chain's composer (race and lobby).
 */
import { EffectComposer, MaskPass } from 'postprocessing';
import type { Timer } from 'postprocessing';
import type { WebGLRenderTarget, WebGLRenderer } from 'three';

/**
 * EffectComposer whose OUTPUT buffer never multisamples. postprocessing clones the input buffer for the
 * output (same MSAA count) and its `multisampling` setter changes both, but only the RenderPass draws
 * geometry, into the input buffer; every later pass (AO composite, effects, SMAA) writes a full-screen
 * quad, where samples add nothing but memory (a 4x half-float colour + depth: ~95 MB at 1080p) and a
 * resolve per frame. The input buffer keeps the tier's MSAA. The lobby uses it too.
 *
 * For the same reason no pass after the scene pass draws into the multisampled input buffer: the two buffers
 * swap after every pass that needs it, so with an odd number of those before it (AO on High) a pass would draw
 * its full-screen quad into the MSAA buffer and pay a 4x resolve (0.7 ms at 1536x864 on an M-series Mac for the
 * NaN guard). Once the scene pass is done, a single-sampled spare of the output's size takes the MSAA buffer's
 * place in the ping-pong.
 */
export class LookComposer extends EffectComposer {
  private spare: WebGLRenderTarget | null = null;

  get multisampling(): number {
    return this.inputBuffer.samples;
  }
  set multisampling(value: number) {
    super.multisampling = value;
    const out = this.outputBuffer;
    if (out && out.samples !== 0) { out.samples = 0; out.dispose(); }
  }

  /** The single-sampled stand-in for the input buffer, at the output buffer's size (scaled buffers included). */
  private spareBuffer(): WebGLRenderTarget {
    const out = this.outputBuffer;
    if (!this.spare) {
      this.spare = out.clone();
      this.spare.samples = 0;
      this.spare.texture.name = 'LookComposer.Spare';
    }
    if (this.spare.width !== out.width || this.spare.height !== out.height) this.spare.setSize(out.width, out.height);
    return this.spare;
  }

  /** EffectComposer.render, except that after the scene pass the MSAA input buffer is never drawn into again. */
  override render(deltaTime?: number): void {
    const msaa = this.inputBuffer;
    if (msaa.samples === 0 || this.passes.some((p) => p instanceof MaskPass)) { super.render(deltaTime); return; }
    const self = this as unknown as {
      renderer: WebGLRenderer; timer: Timer; depthRenderTarget: WebGLRenderTarget | null;
      blitDepthBuffer(rt: WebGLRenderTarget): void;
    };
    if (deltaTime === undefined) { self.timer.update(); deltaTime = self.timer.getDelta(); }
    const spare = this.spareBuffer();
    let input = msaa;
    let output = this.outputBuffer;
    for (const pass of this.passes) {
      if (!pass.enabled) continue;
      pass.render(self.renderer, input, output, deltaTime, false);
      if ((pass as unknown as { needsDepthBlit?: boolean }).needsDepthBlit && self.depthRenderTarget !== null) self.blitDepthBuffer(input);
      if (pass.needsSwap) {
        const was = input;
        input = output;
        output = was === msaa ? spare : was;
      }
    }
  }

  override dispose(): void {
    this.spare?.dispose();
    this.spare = null;
    super.dispose();
  }
}
