/**
 * Post-processing chain (pmndrs postprocessing), HDR half-float buffers:
 *
 *   render -> [AO, High only] -> bloom -> exposure -> ACES tone map
 *          -> colour grade (warm highlights / cool shadows, the key art) -> vignette
 *          -> [SMAA on Medium; High uses 4x MSAA in the render pass (input buffer only, LookComposer)]
 *
 * Low ('lite' chain, look/profile.ts): render -> ONE effect pass (FXAA, 2-level bloom, exposure, ACES,
 * grade, vignette) at 0.75 of the CSS pixels, no AO, no MSAA, no SMAA pass. The scene buffer stays
 * half-float: the bloom threshold and the exposure work on HDR values (an 8-bit buffer clips them).
 *
 * Bloom is tuned "selective by threshold": unlit glows (MAT.glowTeal,
 * emissive cracks, VFX) sit well above 1.0 in HDR and bloom; lit snow stays
 * under the threshold so it never blows out.
 *
 * Taking over rendering: this component renders the frame in a priority-1
 * useFrame, which stops R3F's own render call.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { Color, HalfFloatType, Uniform, Vector2 } from 'three';
import type { Material, WebGLRenderTarget, WebGLRenderer } from 'three';
import {
  BlendFunction, BloomEffect, Effect, EffectAttribute, EffectComposer, EffectPass, FXAAEffect, RenderPass, SMAAEffect, SMAAPreset, ToneMappingEffect,
  ToneMappingMode, VignetteEffect,
} from 'postprocessing';
import type { Pass } from 'postprocessing';
import { LIGHT_PRESETS, lookZone } from './Lighting';
import type { LightPreset, LookTrack } from './Lighting';
import { useLookQuality } from './quality';
import { LookComposer } from './composer';
import { FinitePass, nanTestMesh } from './finitePass';
import { raceWarm, warmPostChain } from '../warm';
// the one runtime controller decides the buffer scale, AO off and the MSAA cap (look/governor.tsx)
import { governorPost, renderScale } from './governor';
import { perfFrameBegin, perfFrameEnd, perfsimActive } from '../fx/perfsim';
import { frameShared } from '../shared';
import { PLAYER_SEAT, getRunner } from '../../game/loop';

/**
 * Light speed blur (High and Ultra): the picture smears a little away from the screen centre at speed and more
 * while boosting; the middle third (the seal, the road ahead) stays sharp. Six taps of the scene buffer.
 */
class SpeedBlurEffect extends Effect {
  constructor() {
    super('LookSpeedBlur', /* glsl */ `
      uniform float uAmount;
      uniform float uAspect;
      void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
        vec2 d = uv - vec2(0.5, 0.56);
        float edge = smoothstep(0.16, 0.62, length(d * vec2(uAspect, 1.0)));
        float k = uAmount * edge;
        if (k < 0.0015) { outputColor = inputColor; return; }
        vec3 acc = inputColor.rgb;
        for (int i = 1; i < 6; i++) acc += texture2D(inputBuffer, uv - d * k * float(i) / 5.0).rgb;
        outputColor = vec4(acc / 6.0, inputColor.a);
      }`, {
      attributes: EffectAttribute.CONVOLUTION,
      uniforms: new Map<string, Uniform>([['uAmount', new Uniform(0)], ['uAspect', new Uniform(1.6)]]),
    });
  }
}

class ExposureEffect extends Effect {
  constructor(exposure: number) {
    super('LookExposure', /* glsl */ `
      uniform float uExposure;
      void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
        outputColor = vec4(inputColor.rgb * uExposure, inputColor.a);
      }`, { blendFunction: BlendFunction.SRC, uniforms: new Map([['uExposure', new Uniform(exposure)]]) });
  }
}

class GradeEffect extends Effect {
  constructor(g: LightPreset['grade']) {
    super('LookGrade', /* glsl */ `
      uniform vec3 uShadows; uniform vec3 uHighs; uniform float uAmount; uniform float uSat; uniform float uContrast;
      float lkLum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
      void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
        vec3 c = max(inputColor.rgb, 0.0);
        float l = lkLum(c);
        // split tone, luminance preserving
        vec3 tint = mix(uShadows, uHighs, smoothstep(0.04, 0.55, l));
        vec3 toned = c * tint / max(lkLum(tint), 1e-3);
        c = mix(c, toned, uAmount);
        // gentle contrast around mid grey (perceptual), then saturation
        vec3 pc = pow(c, vec3(1.0 / 2.2));
        pc = (pc - 0.5) * uContrast + 0.5;
        c = pow(max(pc, 0.0), vec3(2.2));
        l = lkLum(c);
        c = mix(vec3(l), c, uSat);
        outputColor = vec4(c, inputColor.a);
      }`, {
      blendFunction: BlendFunction.SRC,
      uniforms: new Map<string, Uniform>([
        ['uShadows', new Uniform(new Color(g.shadows))],
        ['uHighs', new Uniform(new Color(g.highlights))],
        ['uAmount', new Uniform(g.amount)],
        ['uSat', new Uniform(g.saturation)],
        ['uContrast', new Uniform(g.contrast)],
      ]),
    });
  }
}

/**
 * Test switches (profiling only): AO off, MSAA override, post chain off; `finiteOff` drops the NaN/Inf guard pass,
 * `nanTest` draws a NaN quad in front of the camera (to check the guard in a browser).
 */
export const postDebug = { aoOff: false, msaa: -1, off: false, level: 0, composer: null as EffectComposer | null, finiteOff: false, nanTest: false };
if (typeof window !== 'undefined') (window as unknown as { __sealPost?: typeof postDebug }).__sealPost = postDebug;

/** The composer's buffers and passes at `scale` x the drawing buffer (EffectComposer.setSize without resizing the canvas). */
function scaleComposer(c: EffectComposer, gl: WebGLRenderer, scale: number): void {
  const db = gl.getDrawingBufferSize(new Vector2());
  const w = Math.max(1, Math.round(db.x * scale));
  const h = Math.max(1, Math.round(db.y * scale));
  c.inputBuffer.setSize(w, h);
  c.outputBuffer.setSize(w, h);
  (c as unknown as { depthRenderTarget: WebGLRenderTarget | null }).depthRenderTarget?.setSize(w, h);
  for (const pass of c.passes) pass.setSize(w, h);
}

type AoPass = Pass & { configuration: Record<string, unknown>; setSize(w: number, h: number): void; setQualityMode(m: string): void };

export function PostFX({ track = 'glacier', enabled = true }: { track?: LookTrack; enabled?: boolean }) {
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  const camera = useThree((s) => s.camera);
  const size = useThree((s) => s.size);
  const dpr = useThree((s) => s.viewport.dpr);
  const q = useLookQuality();
  const p = LIGHT_PRESETS[track];
  const exposureRef = useRef<ExposureEffect | null>(null);
  const gradeRef = useRef<GradeEffect | null>(null);
  const blurRef = useRef<SpeedBlurEffect | null>(null);
  const blurLevel = useRef(0);
  const finiteRef = useRef<FinitePass | null>(null);
  const nanMesh = useRef<ReturnType<typeof nanTestMesh> | null>(null);
  const [aoCtor, setAoCtor] = useState<null | (new (...a: unknown[]) => AoPass)>(null);
  const aoRef = useRef<AoPass | null>(null);

  // AO code loads only when the High tier wants it
  useEffect(() => {
    if (!q.ao || aoCtor) return;
    let live = true;
    void import('n8ao').then((m) => { if (live) setAoCtor(() => m.N8AOPostPass as unknown as new (...a: unknown[]) => AoPass); });
    return () => { live = false; };
  }, [q.ao, aoCtor]);

  const composer = useMemo(() => {
    const c = new LookComposer(gl, { frameBufferType: HalfFloatType, multisampling: q.aa === 'msaa' ? q.msaa : 0 });
    c.addPass(new RenderPass(scene, camera));
    aoRef.current = null;
    if (q.ao && aoCtor) {
      const ao = new aoCtor(scene, camera, size.width, size.height);
      ao.configuration.aoRadius = 1.6;
      ao.configuration.distanceFalloff = 0.6;
      ao.configuration.intensity = 2.2;
      ao.configuration.color = new Color('#3c4f86');
      ao.configuration.halfRes = true;
      ao.configuration.gammaCorrection = false;
      // no transparency pre-pass: it renders the scene twice more every frame (transparent objects only)
      // plus 4 whole-scene traversals on the CPU (3-10 % of a High frame). Setting the flag alone does not
      // stick (it is already false; N8AO's auto-detect turns it on at the first transparent object it finds).
      (ao as unknown as { autoDetectTransparency: boolean }).autoDetectTransparency = false;
      ao.configuration.transparencyAware = false;
      ao.setQualityMode('Performance');
      c.addPass(ao);
      // the runtime controller toggles this flag; the chain is never rebuilt mid-race (a rebuild recompiles every pass: seconds of stall)
      aoRef.current = ao;
    }
    // the scene buffer must hold finite numbers before the bloom and the speed blur read it: one NaN or Inf pixel
    // (a shader's pow() of a negative, a normalize(0)) became large black blocks through the bloom's mip chain
    const finite = new FinitePass();
    c.addPass(finite);
    finiteRef.current = finite;
    // quality profile (look/profile.ts): bloom levels (0 = none), and the anti-aliasing. FXAA ('lite' chain, Low)
    // goes FIRST in the one merged pass, because it resamples the scene buffer around each pixel; SMAA
    // (Medium) is its own pass after the colour pass; MSAA is in the scene buffer.
    const exposure = new ExposureEffect(p.exposure);
    const grade = new GradeEffect(p.grade);
    const blur = q.motionBlur && q.aa !== 'fxaa' ? new SpeedBlurEffect() : null;
    blurRef.current = blur;
    const effects: Effect[] = [
      ...(q.aa === 'fxaa' ? [new FXAAEffect()] : []),
      ...(blur ? [blur] : []),
      ...(q.bloomLevels > 0 ? [new BloomEffect({
        luminanceThreshold: p.bloom.threshold,
        luminanceSmoothing: p.bloom.smoothing,
        intensity: p.bloom.intensity,
        mipmapBlur: true,
        radius: p.bloom.radius,
        levels: q.bloomLevels,
      })] : []),
      exposure,
      new ToneMappingEffect({ mode: ToneMappingMode.ACES_FILMIC }),
      grade,
      new VignetteEffect({ offset: p.vignette.offset, darkness: p.vignette.darkness }),
    ];
    c.addPass(new EffectPass(camera, ...effects));
    exposureRef.current = exposure;
    gradeRef.current = grade;
    if (q.aa === 'smaa') c.addPass(new EffectPass(camera, new SMAAEffect({ preset: SMAAPreset.MEDIUM })));
    return c;
  // size is applied below; rebuilding on resize would be wasteful
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gl, scene, camera, q, p, aoCtor]);

  useEffect(() => () => composer.dispose(), [composer]);
  // the test NaN quad (postDebug.nanTest) leaves with the scene
  useEffect(() => () => {
    const m = nanMesh.current;
    if (!m) return;
    m.removeFromParent();
    m.geometry.dispose();
    (m.material as Material).dispose();
    nanMesh.current = null;
  }, [scene]);
  // the chain's own programs compile in parallel before its first render (a rebuilt chain waits the same way:
  // the last frame stays up for a moment instead of the page stalling)
  const postReady = useRef<EffectComposer | null>(null);
  useEffect(() => {
    let live = true;
    const ready = () => { if (live) postReady.current = composer; };
    try { void warmPostChain(gl, composer).then(ready, ready); } catch { ready(); }
    return () => { live = false; };
  }, [gl, composer]);
  // buffers at the drawing buffer's size times the dynamic resolution scale (the canvas itself never resizes for it)
  const applied = useRef(-1);
  useEffect(() => {
    composer.setSize(size.width, size.height);
    applied.current = -1;
  }, [composer, size.width, size.height, dpr]);

  useFrame((_, dt) => {
    // the runtime controller (look/governor.tsx) drops AO and caps MSAA without a rebuild
    const gp = governorPost();
    if (aoRef.current) aoRef.current.enabled = !gp.aoOff && !postDebug.aoOff;
    postDebug.composer = composer;
    postDebug.level = gp.aoOff ? (gp.msaaCap < q.msaa ? 2 : 1) : 0;
    if (finiteRef.current) finiteRef.current.enabled = !postDebug.finiteOff;
    if (postDebug.nanTest || nanMesh.current) {
      if (postDebug.nanTest && !nanMesh.current) { nanMesh.current = nanTestMesh(); scene.add(nanMesh.current); }
      const nm = nanMesh.current!;
      nm.visible = postDebug.nanTest;
      if (nm.visible) { nm.position.set(0, 0, -2).applyMatrix4(camera.matrixWorld); nm.quaternion.copy(camera.quaternion); }
    }
    const wantMsaa = postDebug.msaa >= 0 ? postDebug.msaa : Math.min(gp.msaaCap, q.msaa);
    if (composer.multisampling !== wantMsaa) composer.multisampling = wantMsaa;
    const ex = exposureRef.current;
    // zone blends (tunnel, cavern, underwater) come from the lighting rig
    const live = lookZone.preset === p;
    if (ex) ex.uniforms.get('uExposure')!.value = live ? lookZone.exposure : p.exposure;
    const gr = gradeRef.current;
    if (gr && live) {
      const g = lookZone.grade;
      (gr.uniforms.get('uShadows')!.value as Color).copy(g.shadows);
      (gr.uniforms.get('uHighs')!.value as Color).copy(g.highlights);
      gr.uniforms.get('uAmount')!.value = g.amount;
      gr.uniforms.get('uSat')!.value = g.saturation;
      gr.uniforms.get('uContrast')!.value = g.contrast;
    }
    // speed blur: a little at racing speed, more while boosting, eased
    const bl = blurRef.current;
    if (bl) {
      const r = getRunner();
      const me = r?.state.seals[PLAYER_SEAT];
      const racing = r?.state.phase === 'racing';
      const spd = frameShared.speed[PLAYER_SEAT] ?? 0;
      const want = racing && me ? Math.min(1, Math.max(0, spd - 14) / 10) * 0.012 + (me.boostTicksLeft > 0 ? 0.022 : 0) : 0;
      blurLevel.current += (want - blurLevel.current) * (1 - Math.exp(-4 * Math.min(dt, 0.1)));
      bl.uniforms.get('uAmount')!.value = blurLevel.current;
      bl.uniforms.get('uAspect')!.value = size.width / Math.max(1, size.height);
    }
    // the scene's warm-up (render/warm.ts) holds renders while programs compile in parallel
    if (raceWarm.hold || postReady.current !== composer) return;
    const scale = renderScale();
    if (applied.current !== scale) { scaleComposer(composer, gl, scale); applied.current = scale; }
    // test flags only (?gpuballast, ?frametime): a slower GPU, synchronised frame timing
    const perf = perfsimActive();
    if (perf) perfFrameBegin(gl);
    if (enabled && !postDebug.off) composer.render(dt);
    else gl.render(scene, camera);
    if (perf) perfFrameEnd(gl, composer.inputBuffer.width, composer.inputBuffer.height);
    raceWarm.drawn++;
  }, 1);
  return null;
}
