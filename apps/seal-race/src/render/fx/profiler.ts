/**
 * Test-only frame profiler (used through `window.__lookFx.profile()`).
 *
 * Wraps `renderer.render` for a number of frames and records, per render call,
 * the draw calls, triangles and CPU time, plus GPU time when the browser
 * exposes EXT_disjoint_timer_query_webgl2. Calls are labelled by their target:
 * 'main' (the scene into the post chain, including the shadow map and the
 * transmission pass three runs inside it), 'reflection', 'post' (full-screen
 * passes) and so on. Also counts what is in the scene by layer name.
 */
import type { Camera, Object3D, Scene, WebGLRenderer, WebGLRenderTarget } from 'three';

interface Row { calls: number; tris: number; cpu: number; gpu: number; n: number }

function labelOf(scene: Object3D, camera: Camera, target: WebGLRenderTarget | null): string {
  const tex = target?.texture?.name ?? '';
  if (tex.includes('reflection')) return 'reflection';
  if (!(scene as Scene).isScene) return 'post';
  if (camera.type === 'OrthographicCamera') return 'post-ortho';
  return tex ? `scene:${tex}` : 'scene';
}

export async function profileFrames(gl: WebGLRenderer, frames = 120): Promise<Record<string, unknown>> {
  const ctx = gl.getContext() as WebGL2RenderingContext;
  const ext = ctx.getExtension('EXT_disjoint_timer_query_webgl2') as { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  const rows = new Map<string, Row>();
  const pending: { q: WebGLQuery; label: string }[] = [];
  const orig = gl.render.bind(gl);
  const prevReset = gl.info.autoReset;
  gl.info.autoReset = false;
  let shadowCalls = 0;
  let depth = 0;
  let idx = 0;
  gl.render = (scene: Object3D, camera: Camera) => {
    const rt = gl.getRenderTarget();
    let label = labelOf(scene, camera, rt);
    if (label.startsWith('post')) label += `#${idx}:${rt ? `${rt.width}x${rt.height}${rt.samples ? 'ms' + rt.samples : ''}` : 'screen'}`;
    idx++;
    const c0 = gl.info.render.calls, t0 = gl.info.render.triangles;
    const p0 = performance.now();
    let q: WebGLQuery | null = null;
    if (ext && depth === 0) { q = ctx.createQuery(); if (q) ctx.beginQuery(ext.TIME_ELAPSED_EXT, q); }
    depth++;
    try { orig(scene, camera); } finally { depth--; }
    if (q && ext) { ctx.endQuery(ext.TIME_ELAPSED_EXT); pending.push({ q, label }); }
    const r = rows.get(label) ?? { calls: 0, tris: 0, cpu: 0, gpu: 0, n: 0 };
    r.calls += gl.info.render.calls - c0; r.tris += gl.info.render.triangles - t0; r.cpu += performance.now() - p0; r.n++;
    rows.set(label, r);
  };
  // shadow-map draws happen inside 'scene'; count them separately through the shadow camera
  const sm = gl.shadowMap as unknown as { render: (...a: unknown[]) => void };
  const origShadow = sm.render.bind(sm);
  sm.render = (...a: unknown[]) => { const c0 = gl.info.render.calls; origShadow(...a); shadowCalls += gl.info.render.calls - c0; };
  const fs: number[] = [];
  let last = performance.now();
  for (let i = 0; i < frames; i++) {
    await new Promise((r) => requestAnimationFrame(r));
    idx = 0;
    const now = performance.now();
    fs.push(now - last);
    last = now;
  }
  gl.render = orig as typeof gl.render;
  sm.render = origShadow;
  gl.info.autoReset = prevReset;
  // collect GPU timings (they arrive a few frames late)
  await new Promise((r) => setTimeout(r, 200));
  let gpuOk = !!ext;
  if (ext) {
    const disjoint = ctx.getParameter(ext.GPU_DISJOINT_EXT);
    for (const { q, label } of pending) {
      if (ctx.getQueryParameter(q, ctx.QUERY_RESULT_AVAILABLE) && !disjoint) {
        const ns = ctx.getQueryParameter(q, ctx.QUERY_RESULT) as number;
        rows.get(label)!.gpu += ns / 1e6;
      } else gpuOk = false;
      ctx.deleteQuery(q);
    }
  }
  fs.sort((a, b) => a - b);
  const avgMs = fs.reduce((a, b) => a + b, 0) / fs.length;
  const out: Record<string, unknown> = {
    fps: Math.round(1000 / avgMs), p99ms: +fs[Math.floor(fs.length * 0.99)]!.toFixed(1), gpuTimer: gpuOk,
    shadowCallsPerFrame: Math.round(shadowCalls / frames),
  };
  for (const [k, r] of rows) {
    out[k] = { perFrame: +(r.n / frames).toFixed(2), calls: Math.round(r.calls / frames), ktris: Math.round(r.tris / frames / 1000), cpuMs: +(r.cpu / frames).toFixed(2), gpuMs: +(r.gpu / frames).toFixed(2) };
  }
  return out;
}

/** Triangles and draw objects in the scene by top-level name (visible meshes only, instanced counted). */
export function sceneBudget(scene: Object3D): Record<string, string> {
  const by = new Map<string, { objs: number; tris: number; shadow: number }>();
  scene.traverseVisible((o) => {
    const m = o as Object3D & { isMesh?: boolean; geometry?: { index: { count: number } | null; attributes: { position?: { count: number } } }; count?: number; isInstancedMesh?: boolean; material?: { name?: string } };
    if (!m.isMesh || !m.geometry) return;
    const per = (m.geometry.index ? m.geometry.index.count : m.geometry.attributes.position?.count ?? 0) / 3;
    const inst = m.isInstancedMesh ? (m.count ?? 1) : 1;
    const igeo = (m.geometry as unknown as { isInstancedBufferGeometry?: boolean; instanceCount?: number });
    const n = igeo.isInstancedBufferGeometry ? Math.min(igeo.instanceCount ?? 1, 1e6) : inst;
    let top: Object3D = o;
    while (top.parent && top.parent.parent) top = top.parent;
    const key = (m.name || m.material?.name || top.name || top.type).slice(0, 40);
    const r = by.get(key) ?? { objs: 0, tris: 0, shadow: 0 };
    r.objs++; r.tris += per * n; if (o.castShadow) r.shadow += per * n;
    by.set(key, r);
  });
  return Object.fromEntries([...by.entries()].sort((a, b) => b[1].tris - a[1].tris).slice(0, 30)
    .map(([k, r]) => [k, `${r.objs} obj, ${Math.round(r.tris / 1000)}k tris${r.shadow ? `, ${Math.round(r.shadow / 1000)}k shadow` : ''}`]));
}
