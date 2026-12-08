/**
 * The planar reflection renders the scene from a mirror camera into its own target. A reflective surface the
 * mirror camera also draws (one the main camera had not drawn lately, e.g. Ice Canyon's dive floor under the
 * lake) sampled that same target: a feedback loop (Chrome: GL_INVALID_OPERATION, the draw dropped; elsewhere
 * undefined pixels). During the mirror pass every reflective surface must see the plain black texture and the
 * reflection switched off; afterwards the surfaces get the new reflection.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BufferGeometry, Float32BufferAttribute, Mesh, PerspectiveCamera, Scene, Vector2 } from 'three';
import type { WebGLRenderTarget } from 'three';
import { REFL, reflDebug, reflectBeforeRender } from '../src/render/look/surfaces/reflection.ts';
import { LOOK_TIME } from '../src/render/look/surfaces/core.ts';

function fakeRenderer() {
  let target: WebGLRenderTarget | null = null;
  const during: { tex: unknown; on: number; target: WebGLRenderTarget | null }[] = [];
  const r = {
    autoClear: true,
    shadowMap: { autoUpdate: true },
    xr: { enabled: false },
    state: { buffers: { depth: { setMask: () => {} } } },
    getDrawingBufferSize: (v: Vector2) => v.set(1280, 720),
    getRenderTarget: () => target,
    setRenderTarget: (t: WebGLRenderTarget | null) => { target = t; },
    clear: () => {},
    render: () => { during.push({ tex: REFL.tex.value, on: REFL.on.value, target }); },
  };
  return { r, during };
}

test('the mirror pass never samples its own target, and the surfaces get it afterwards', () => {
  reflDebug.full = true; // every surface counts (no screen-coverage test without a real projection)
  const ice = new Mesh(new BufferGeometry().setAttribute('position', new Float32BufferAttribute([-50, 0, -50, 50, 0, -50, 0, 0, 50], 3)));
  ice.updateMatrixWorld();
  const cam = new PerspectiveCamera(50, 16 / 9, 0.1, 500);
  cam.position.set(0, 3, 10);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  const { r, during } = fakeRenderer();
  const scene = new Scene();
  for (let frame = 1; frame <= 4; frame++) {
    LOOK_TIME.value = frame * 0.016;
    reflectBeforeRender(r as never, scene, cam, ice.geometry, ice);
  }
  assert.ok(during.length >= 1, 'the mirror rendered');
  for (const d of during) {
    assert.ok(d.target, 'into its own target');
    assert.notEqual(d.tex, d.target!.texture, 'no surface samples the target being drawn');
    assert.equal(d.on, 0, 'reflection off inside the mirror pass');
  }
  const last = during.at(-1)!;
  assert.equal(REFL.tex.value, last.target!.texture, 'after the pass the surfaces read the new reflection');
  assert.equal(REFL.on.value, 1);
  reflDebug.full = false;
});
