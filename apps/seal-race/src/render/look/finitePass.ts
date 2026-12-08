/**
 * Safety net in the post chain: every pixel of the HDR scene buffer that is not a finite number (NaN or
 * Infinity) becomes black, and every value is capped under half float's largest (65504), BEFORE the bloom
 * and the speed blur read the buffer. Without it one bad pixel spreads: the bloom's mip chain carries it
 * into every coarser level and its upsampling stretches it into large screen-aligned black blocks (or
 * blacks out the whole screen). One full-screen pass, one texture read per pixel.
 *
 * The test is on the float's bits (exponent all ones), not isnan()/isinf(): fast-math shader compilers
 * (Metal through ANGLE among them) may fold those to false.
 */
import { GLSL3, Mesh, NoBlending, PlaneGeometry, ShaderMaterial, Uniform } from 'three';
import type { Texture } from 'three';
import { ShaderPass } from 'postprocessing';

/** Largest value kept in the scene buffer (half float's maximum is 65504). */
export const FINITE_CAP = 60000;

export const FINITE_FRAG = /* glsl */ `
precision highp float;
uniform highp sampler2D inputBuffer;
in vec2 vUv;
out highp vec4 finiteColor;
void main() {
  vec4 c = texture(inputBuffer, vUv);
  // exponent bits all set: Infinity or NaN (a mix() with 0 keeps a NaN, so pick per component)
  bvec4 bad = equal(floatBitsToUint(c) & 0x7f800000u, uvec4(0x7f800000u));
  c = vec4(bad.x ? 0.0 : c.x, bad.y ? 0.0 : c.y, bad.z ? 0.0 : c.z, bad.w ? 1.0 : c.w);
  finiteColor = vec4(clamp(c.rgb, -${FINITE_CAP}.0, ${FINITE_CAP}.0), c.a);
}`;

const VERT = /* glsl */ `
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 1.0, 1.0);
}`;

/**
 * Test only (`postDebug.nanTest`): a small quad whose every pixel is NaN (the bits, so no compiler folds
 * it), written as is (no blending: a blend with a NaN factor does not give NaN on every GPU and frame). Without
 * FinitePass it blacked out a block across the middle of the screen on an M-series Mac.
 */
export function nanTestMesh(): Mesh {
  const m = new Mesh(new PlaneGeometry(0.02, 0.02), new ShaderMaterial({
    name: 'LookNanTest',
    glslVersion: GLSL3,
    vertexShader: 'void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: 'precision highp float;\nout highp vec4 nanColor;\nvoid main() { nanColor = vec4(uintBitsToFloat(0x7fc00000u)); }',
    blending: NoBlending,
    depthTest: false,
    depthWrite: false,
  }));
  m.name = 'nan-test';
  m.frustumCulled = false;
  m.renderOrder = 999;
  return m;
}

export class FinitePass extends ShaderPass {
  constructor() {
    super(new ShaderMaterial({
      name: 'LookFinite',
      glslVersion: GLSL3,
      uniforms: { inputBuffer: new Uniform<Texture | null>(null) },
      vertexShader: VERT,
      fragmentShader: FINITE_FRAG,
      blending: NoBlending,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    }), 'inputBuffer');
    this.name = 'FinitePass';
  }
}
