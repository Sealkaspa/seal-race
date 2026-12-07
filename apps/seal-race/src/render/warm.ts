/**
 * Shader and texture warm-up, spread over frames.
 *
 * The race scene's first frame used to freeze the page for 0.5–4.6 s: every
 * program was compiled and linked synchronously (the main thread waits on the
 * GPU process at the first use), and every texture was uploaded in one go.
 * This module does the same work in small steps instead:
 *
 *  1. compile: programs are created in batches against the post chain's HDR
 *     target (the scene is always drawn into a half-float target, so the
 *     on-screen variants are never needed). With KHR_parallel_shader_compile
 *     the driver compiles and links them on its own threads;
 *  2. link: once a program reports it is ready, its uniform and attribute
 *     tables are read (each a short synchronous call), a few per frame;
 *  3. draw: the scene is drawn in batches of objects into a tiny target with
 *     everything shown and unculled. That uploads geometry, builds the
 *     shadow-map and transmission programs and allocates three's transmission
 *     target;
 *  4. textures: every texture the materials reference is uploaded, a few per
 *     frame.
 *
 * Used twice: by the lobby (`RacePrep`), which builds the chosen track's race
 * scene off-screen and warms it while the players wait, and by the race scene
 * itself at mount (`compileAll` in shared.ts), which then only finds what the
 * lobby did not get to. While a race-mount job runs, the post chain skips its
 * renders (`raceWarm.hold`), so nothing blocks on a program that is still
 * compiling; the loading screen covers the scene meanwhile.
 *
 * Programs survive the lobby's off-screen scene being unmounted through
 * `pinPrograms` (three frees a program when no material uses it any more).
 */
import { createContext } from 'react';
import { currentLookQuality } from './look/quality';
import { BufferGeometry, Float32BufferAttribute, HalfFloatType, Material as ThreeMaterial, Mesh, Object3D, OrthographicCamera, Scene, WebGLRenderTarget } from 'three';
import type { Camera, Light, Material, Texture, WebGLRenderer } from 'three';

type Program = { program?: unknown; usedTimes: number; isReady(): boolean; getUniforms(): unknown; getAttributes(): unknown; destroy(): void };
type Drawable = Object3D & { material?: Material | Material[]; isMesh?: boolean; isPoints?: boolean; isLine?: boolean; isSprite?: boolean };

/**
 * True inside the lobby's off-screen copy of the race scene: layers skip what
 * only makes sense on screen (timed prewarms, test hooks, the post chain).
 */
export const PrepContext = createContext(false);

/** The race scene's warm-up state (read by the post chain and the loading screen). */
export const raceWarm = {
  /** A race-mount warm-up is running: the post chain skips its renders. */
  hold: false,
  /** Frames the post chain has drawn since the last race-mount warm-up finished. */
  drawn: 0,
  /** performance.now() of the last finished race-mount job (0 = none yet). */
  doneAt: 0,
};

/** Log of finished jobs (test hook: `__lookFx.warm()`). */
export const warmLog: { kind: string; ms: number; programs: number; textures: number; draws: number; frames: number; maxLinkMs: number; slowLinks: number; timedOut: number; newInDraw: number; stepMax: Record<string, number> }[] = [];

const hdrTargets = new Map<number, WebGLRenderTarget>();
/**
 * A small half-float target like the post chain's scene buffer, with the tier's MSAA sample count.
 * Programs compiled against it get the post chain's keys, and draws into it build the same GPU
 * pipeline states (on Metal those are made at the first draw with a given program, target format
 * and sample count; a mismatch here left that work for the race's first frames).
 */
function hdr(): WebGLRenderTarget {
  const samples = currentLookQuality().msaa;
  let t = hdrTargets.get(samples);
  if (!t) { t = new WebGLRenderTarget(4, 4, { type: HalfFloatType, samples }); hdrTargets.set(samples, t); }
  return t;
}

const Object3DProto = Object3D.prototype;
const MaterialProto = ThreeMaterial.prototype;
/** Longest wait for the driver to finish the programs (ms). */
const LINK_TIMEOUT_MS = 8000;

const drawableOf = (o: Object3D): o is Drawable & { material: Material | Material[] } => {
  const d = o as Drawable;
  return !!d.material && !!(d.isMesh || d.isPoints || d.isLine || d.isSprite);
};

/** Visible including every ancestor. */
function shown(o: Object3D): boolean {
  for (let x: Object3D | null = o; x; x = x.parent) if (!x.visible) return false;
  return true;
}

/**
 * A light-only stand-in for the scene: the same lights (copies), fog and
 * environment, so programs compiled against it get the same keys as in the
 * scene itself, without walking thousands of objects for every compile call.
 */
function keySceneOf(scene: Scene): Scene {
  const key = new Scene();
  key.fog = scene.fog;
  key.environment = scene.environment;
  key.environmentIntensity = scene.environmentIntensity;
  scene.traverse((o) => {
    const l = o as Light;
    if (!l.isLight || !shown(l)) return;
    const c = l.clone(false);
    c.matrixAutoUpdate = false;
    c.matrixWorld.copy(l.matrixWorld);
    key.add(c);
  });
  return key;
}

const materialsOf = (o: Drawable): Material[] => (Array.isArray(o.material) ? o.material : o.material ? [o.material] : []);

/** Every texture a material references (its own maps and its uniforms), skipping render targets. */
export function texturesOf(materials: Iterable<Material>, out = new Set<Texture>()): Set<Texture> {
  for (const m of materials) {
    const rec = m as unknown as Record<string, unknown> & { uniforms?: Record<string, { value: unknown } | undefined> };
    const vals: unknown[] = Object.values(rec);
    if (rec.uniforms) for (const u of Object.values(rec.uniforms)) vals.push(u?.value);
    for (const v of vals) {
      const t = v as (Texture & { isRenderTargetTexture?: boolean }) | null;
      if (t && t.isTexture && !t.isRenderTargetTexture && t.image) out.add(t);
    }
  }
  return out;
}

function needsUpload(gl: WebGLRenderer, t: Texture): boolean {
  const p = gl.properties.get(t) as { __version?: number };
  return t.version > 0 && p.__version !== t.version;
}

export interface WarmJob {
  readonly done: boolean;
  /** Programs created and still compiling. */
  readonly compiling: number;
  /** Runs work for about `budgetMs` (at least one unit of work). Returns true when finished. */
  step(budgetMs: number): boolean;
  /** Stops; the work done so far stays done. */
  cancel(): void;
}

export interface WarmOptions {
  kind: string;
  /** Draw the objects in batches (geometry upload, shadow and transmission programs). */
  draw?: boolean;
  /** Objects per draw batch. */
  drawBatch?: number;
  /** Objects per compile batch. */
  compileBatch?: number;
  /**
   * Leave out of the draw batches what makes a draw expensive on the GPU: transmissive materials (a
   * full-size transmission pass with mipmaps) and objects with their own render hook (the planar
   * reflection re-draws the scene). Their programs are still compiled. For the lobby.
   */
  lightDraws?: boolean;
  /** At most this many new programs per step (the lobby keeps the driver's queue short). */
  newProgramsPerStep?: number;
  /** At most this many uniform-table reads per step (each is a synchronous call to the driver). */
  linkPerStep?: number;
}

/**
 * A warm-up job over a scene's current content. Call `step()` once per frame
 * (or as often as wanted); it never holds the main thread much longer than
 * the budget, except for a draw batch that meets a program the driver builds
 * synchronously (shadow-map variants).
 */
export function warmScene(gl: WebGLRenderer, scene: Scene, camera: Camera, opts: WarmOptions): WarmJob {
  const t0 = performance.now();
  const keyScene = keySceneOf(scene);
  const drawables: Drawable[] = [];
  scene.traverse((o) => { if (drawableOf(o)) drawables.push(o); });
  const materials = new Set<Material>();
  for (const d of drawables) for (const m of materialsOf(d)) materials.add(m);
  const textures = [...texturesOf(materials)];
  const heavy = (d: Drawable) => d.onBeforeRender !== Object3DProto.onBeforeRender
    || materialsOf(d).some((m) => m.onBeforeRender !== MaterialProto.onBeforeRender || ((m as { transmission?: number }).transmission ?? 0) > 0);
  const toDraw = opts.lightDraws ? drawables.filter((d) => !heavy(d)) : drawables;
  const programs = new Set<Program>();
  const linked = new Set<Program>();
  let compileAt = 0;
  let drawAt = 0;
  let texAt = 0;
  let frames = 0;
  let draws = 0;
  let uploads = 0;
  let finished = false;
  let cancelled = false;
  let maxLinkMs = 0;
  let linkStart = 0;
  let timedOut = 0;
  let programsBeforeDraw = 0;
  let slowLinks = 0;
  const compileBatch = opts.compileBatch ?? 24;
  const drawBatch = opts.drawBatch ?? 40;
  const newPerStep = opts.newProgramsPerStep ?? Infinity;
  const linkPerStep = opts.linkPerStep ?? Infinity;

  const collect = () => {
    for (const m of materials) {
      const p = (gl.properties.get(m) as { currentProgram?: Program }).currentProgram;
      if (p && !linked.has(p)) programs.add(p);
    }
  };

  const withTarget = (fn: () => void) => {
    const prev = gl.getRenderTarget();
    gl.setRenderTarget(hdr());
    try { fn(); } finally { gl.setRenderTarget(prev); }
  };

  /** Draws only `batch` (plus every light): visibility and culling are restored right after. */
  const drawOnly = (batch: Drawable[]) => {
    const keep = new Map<Object3D, [boolean, boolean, boolean]>();
    scene.traverse((o) => {
      keep.set(o, [o.visible, o.frustumCulled, o.castShadow]);
      if (drawableOf(o)) o.visible = false;
      else if (!(o as Light).isLight) o.visible = true;
    });
    // every mesh casts for this draw: the shadow pass builds its depth variants (skinned seals only
    // cast near the player, so their variant used to compile mid-race)
    for (const d of batch) { d.visible = true; d.frustumCulled = false; if (d.isMesh) d.castShadow = true; }
    const autoClear = gl.autoClear;
    gl.autoClear = true;
    try { withTarget(() => gl.render(scene, camera)); } finally {
      gl.autoClear = autoClear;
      for (const [o, [v, f, c]] of keep) { o.visible = v; o.frustumCulled = f; o.castShadow = c; }
    }
  };

  const job: WarmJob = {
    get done() { return finished; },
    get compiling() { let n = 0; for (const p of programs) if (!linked.has(p)) n++; return n; },
    step(budgetMs: number) {
      if (finished || cancelled) return true;
      const ts = performance.now();
      const phase = compileAt < drawables.length ? 'compile' : linked.size < programs.size ? 'link' : drawAt < toDraw.length && opts.draw !== false ? 'draw' : 'tex';
      try { return stepInner(budgetMs); } finally {
        const d = performance.now() - ts;
        if (d > (stepMax[phase] ?? 0)) stepMax[phase] = Math.round(d);
      }
    },
    cancel() { cancelled = true; },
  };
  const stepMax: Record<string, number> = {};
  function stepInner(budgetMs: number): boolean {
    frames++;
    {
      const end = performance.now() + budgetMs;
      let didWork = false;
      const more = () => !didWork || performance.now() < end;
      // 1. compile in batches (every material, hidden objects included; the lights come from the key scene)
      if (compileAt < drawables.length) {
        withTarget(() => {
          // the time check runs per object: one object can bring several new programs (a few ms each).
          // New programs are also capped per step: the driver translates each one on its own main thread
          // and a burst would make the next synchronous call wait for all of them.
          let n = 0;
          const list = gl.info.programs as unknown as unknown[] | null;
          const p0 = list?.length ?? 0;
          while (compileAt < drawables.length && more() && n < compileBatch && (list?.length ?? 0) - p0 < newPerStep) {
            gl.compile(drawables[compileAt++]!, camera, keyScene);
            n++;
            didWork = true;
          }
        });
        collect();
        if (compileAt < drawables.length) return false;
      }
      // 2. read the uniform tables of the programs the driver has finished (non-blocking check).
      // A program freed meanwhile (its material changed or was disposed) counts as done; and after
      // LINK_TIMEOUT_MS the rest is left to the first draw, so a job can never hang.
      if (!linkStart) linkStart = performance.now();
      const late = performance.now() - linkStart > LINK_TIMEOUT_MS;
      let linkedNow = 0;
      for (const p of programs) {
        if (linked.has(p)) continue;
        if (p.program === undefined || p.usedTimes <= 0 || late) { linked.add(p); if (late) timedOut++; continue; }
        if (!p.isReady()) continue;
        if (!more() || linkedNow >= linkPerStep) return false;
        linkedNow++;
        const tl = performance.now();
        p.getUniforms();
        p.getAttributes();
        const dl = performance.now() - tl;
        if (dl > maxLinkMs) maxLinkMs = dl;
        if (dl > 8) slowLinks++;
        linked.add(p);
        didWork = true;
      }
      if (linked.size < programs.size) return false;
      // 3. draw in batches (geometry upload, shadow-map and transmission programs)
      if (opts.draw !== false) {
        if (drawAt === 0) programsBeforeDraw = gl.info.programs?.length ?? 0;
        while (drawAt < toDraw.length && more()) {
          const batch = toDraw.slice(drawAt, drawAt + drawBatch);
          drawAt += batch.length;
          drawOnly(batch);
          draws++;
          didWork = true;
        }
        if (drawAt < toDraw.length) return false;
      }
      // 4. textures still waiting for their upload
      while (texAt < textures.length && more()) {
        const t = textures[texAt++]!;
        if (!needsUpload(gl, t)) continue;
        gl.initTexture(t);
        uploads++;
        didWork = true;
      }
      if (texAt < textures.length) return false;
      finished = true;
      warmLog.push({ kind: opts.kind, ms: Math.round(performance.now() - t0), programs: programs.size, textures: uploads, draws, frames, maxLinkMs: Math.round(maxLinkMs), slowLinks, timedOut, newInDraw: (gl.info.programs?.length ?? 0) - programsBeforeDraw, stepMax });
      if (warmLog.length > 20) warmLog.shift();
      return true;
    }
  }
  return job;
}

/** Runs a job on animation frames with a per-frame budget; resolves when it is done or cancelled. */
export function runOnFrames(job: WarmJob, budgetMs: number): { promise: Promise<boolean>; cancel(): void } {
  let raf = 0;
  let stopped = false;
  let resolveFn: (ok: boolean) => void = () => {};
  const promise = new Promise<boolean>((res) => { resolveFn = res; });
  const tick = () => {
    if (stopped) return;
    let ok = false;
    try { ok = job.step(budgetMs); } catch (e) { console.warn('warm-up', e); stopped = true; resolveFn(false); return; }
    if (ok) { stopped = true; resolveFn(job.done); return; }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  return {
    promise,
    cancel() { if (stopped) return; stopped = true; cancelAnimationFrame(raf); job.cancel(); resolveFn(false); },
  };
}

// ------------------------------------------------------------------ race mount

let raceJob: { cancel(): void } | null = null;

/**
 * The race scene's warm-up at mount: everything the lobby did not prepare is
 * compiled in parallel and drawn in batches while the post chain holds its
 * renders (the loading screen is up). Replaces a synchronous compile + draw.
 */
export function warmRaceScene(gl: WebGLRenderer, scene: Scene, camera: Camera): void {
  if (isPrepRenderer(gl)) return; // the lobby's copy has its own job
  raceJob?.cancel();
  const job = warmScene(gl, scene, camera, { kind: 'race', drawBatch: 80, compileBatch: 64 });
  raceWarm.hold = true;
  raceWarm.drawn = 0;
  // a generous budget: the screen is covered, but the loading screen's own animation should keep running
  const run = runOnFrames(job, 24);
  raceJob = run;
  void run.promise.then(() => {
    if (raceJob !== run) return;
    raceJob = null;
    raceWarm.hold = false;
    raceWarm.doneAt = performance.now();
  });
}

/** The race scene unmounted: stop its job and release the hold. */
export function cancelRaceWarm(): void {
  raceJob?.cancel();
  raceJob = null;
  raceWarm.hold = false;
}

/** The race scene's warm-up is finished and the post chain has drawn `frames` frames since. */
export function raceWarmReady(frames = 6): boolean {
  return !raceWarm.hold && raceWarm.doneAt > 0 && raceWarm.drawn >= frames;
}

/** Uploads the textures of every material in the scene over the next frames (a few per frame). */
export function uploadTexturesSoon(gl: WebGLRenderer, scene: Object3D, budgetMs = 4): void {
  const mats = new Set<Material>();
  scene.traverse((o) => { if (drawableOf(o)) for (const m of materialsOf(o)) mats.add(m); });
  const list = [...texturesOf(mats)].filter((t) => needsUpload(gl, t));
  if (list.length === 0) return;
  let i = 0;
  const tick = () => {
    const end = performance.now() + budgetMs;
    do { const t = list[i++]; if (t && needsUpload(gl, t)) gl.initTexture(t); } while (i < list.length && performance.now() < end);
    if (i < list.length) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/** Compiles every material of a scene against the HDR target, synchronously (only cheap when the programs are already warm). */
export function compileForHdr(gl: WebGLRenderer, scene: Scene, camera: Camera): void {
  // (lights are gathered from the scene itself here: one call, so one walk)
  const prev = gl.getRenderTarget();
  gl.setRenderTarget(hdr());
  try { gl.compile(scene, camera); } finally { gl.setRenderTarget(prev); }
}

// ------------------------------------------------------------------ program pins

/**
 * Keeps every program that exists right now alive until `release()` is called,
 * even when the materials that use them are disposed (the lobby's off-screen
 * race scene). Unused ones are freed on release.
 */
export function pinPrograms(gl: WebGLRenderer): { count: number; release(): void } {
  const list = [...(gl.info.programs as unknown as Program[] | null ?? [])];
  for (const p of list) p.usedTimes++;
  let released = false;
  return {
    count: list.length,
    release() {
      if (released) return;
      released = true;
      const all = gl.info.programs as unknown as Program[] | null;
      for (const p of list) {
        if (--p.usedTimes > 0 || !all) continue;
        const i = all.indexOf(p);
        if (i < 0) continue;
        all[i] = all[all.length - 1]!;
        all.pop();
        p.destroy();
      }
    },
  };
}

let racePins: { release(): void } | null = null;

/** The lobby's prepared programs, kept until the race that uses them is over (replaces earlier pins). */
export function holdRacePins(pins: { release(): void }): void {
  racePins?.release();
  racePins = pins;
}

/** The race scene unmounted (or the lobby prepares another track): free what nothing uses any more. */
export function releaseRacePins(): void {
  racePins?.release();
  racePins = null;
}

let lobbyPins: { release(): void } | null = null;
/** Shader materials whose dispose() waits for releaseLobbyPins (true = it was called meanwhile). */
const held = new Map<Material, boolean>();

/**
 * The lobby is unmounting for a race: its programs (and whatever else is compiled now) stay alive through the
 * race, so the return from the results finds them ready instead of compiling the whole lobby again.
 */
export function holdLobbyPins(pins: { release(): void }): void {
  releaseLobbyPins();
  lobbyPins = pins;
}

/**
 * A pinned program is only found again under the same key, and a ShaderMaterial's key carries a number three gives
 * its shader source while some material with that source is alive: once all of them are disposed, the same
 * source comes back under a new number and the pinned program is never matched. These materials' dispose() is
 * held until releaseLobbyPins, so their sources keep their numbers through the race.
 */
export function holdShaderDisposal(mats: Iterable<Material>): void {
  for (const m of mats) {
    if (!(m as Material & { isShaderMaterial?: boolean }).isShaderMaterial || held.has(m)) continue;
    held.set(m, false);
    m.dispose = () => { held.set(m, true); };
  }
}

/** Every material in a scene (for holdShaderDisposal). */
export function sceneMaterials(root: Object3D): Set<Material> {
  const out = new Set<Material>();
  root.traverse((o) => { if (drawableOf(o)) for (const m of materialsOf(o)) out.add(m); });
  return out;
}

/** The lobby has drawn again (its materials hold their programs themselves): free what nothing uses any more. */
export function releaseLobbyPins(): void {
  for (const [m, disposed] of held) {
    delete (m as unknown as { dispose?: unknown }).dispose;
    if (disposed) m.dispose();
  }
  held.clear();
  lobbyPins?.release();
  lobbyPins = null;
}

const prepRenderers = new WeakSet<object>();
/** The lobby's off-screen copy draws through a wrapper of the page's renderer: its layers' own warm-up calls skip it. */
export function markPrepRenderer(gl: object): void { prepRenderers.add(gl); }
export function isPrepRenderer(gl: object): boolean { return prepRenderers.has(gl); }

// ------------------------------------------------------------------ post chain

/** Every material reachable from a post chain (its passes, their effects and inner passes), a few levels deep. */
export function postMaterials(root: unknown, maxDepth = 5): Set<Material> {
  const out = new Set<Material>();
  const seen = new Set<unknown>();
  const walk = (v: unknown, depth: number) => {
    if (!v || typeof v !== 'object' || seen.has(v) || depth > maxDepth) return;
    seen.add(v);
    const o = v as Record<string, unknown> & { isMaterial?: boolean; isTexture?: boolean; isWebGLRenderTarget?: boolean; isRenderTarget?: boolean; isBufferGeometry?: boolean; domElement?: unknown };
    if (o.isMaterial) { out.add(o as unknown as Material); return; }
    if (o.isTexture || o.isRenderTarget || o.isWebGLRenderTarget || o.isBufferGeometry || o.domElement || ArrayBuffer.isView(o)) return;
    if (v instanceof Map) { for (const x of v.values()) walk(x, depth + 1); return; }
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    for (const k of Object.keys(o)) { if (k === 'renderer' || k === 'parent') continue; walk(o[k], depth + 1); }
  };
  walk(root, 0);
  return out;
}

/**
 * Compiles a post chain's materials in parallel (against a half-float target; the last pass also for the
 * screen) and resolves once the driver has them. The chain's first render then only reads their tables.
 */
export function warmPostChain(gl: WebGLRenderer, composer: { passes: readonly unknown[] }): Promise<void> {
  const mats = postMaterials(composer.passes);
  const last = composer.passes[composer.passes.length - 1] as { fullscreenMaterial?: Material } | undefined;
  const tri = new BufferGeometry();
  tri.setAttribute('position', new Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  tri.setAttribute('uv', new Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
  const cam = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const empty = new Scene();
  const progs = new Set<Program>();
  const compileOne = (m: Material) => {
    try {
      gl.compile(new Mesh(tri, m), cam, empty);
      const p = (gl.properties.get(m) as { currentProgram?: Program }).currentProgram;
      if (p) progs.add(p);
    } catch { /* a material the chain sets up later: its first render compiles it */ }
  };
  const prev = gl.getRenderTarget();
  try {
    gl.setRenderTarget(hdr());
    for (const m of mats) compileOne(m);
    if (last?.fullscreenMaterial) { gl.setRenderTarget(null); compileOne(last.fullscreenMaterial); }
  } finally { gl.setRenderTarget(prev); }
  tri.dispose();
  const t0 = performance.now();
  return new Promise((resolve) => {
    const check = () => {
      let ok = true;
      for (const p of progs) if (p.program !== undefined && !p.isReady()) { ok = false; break; }
      if (ok || performance.now() - t0 > LINK_TIMEOUT_MS) { resolve(); return; }
      setTimeout(check, 16);
    };
    check();
  });
}
