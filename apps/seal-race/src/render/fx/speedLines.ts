/**
 * Speed lines: thin streaks rushing past the camera while boosting.
 *
 * The streaks live in view space (the shader uses only the projection matrix),
 * so they are camera-attached for free: no per-frame matrix work, one draw
 * call, all motion on the GPU. Each streak sits on an ellipse around the view
 * axis that keeps it in the outer part of the screen (never over the seal),
 * runs from far to near and is drawn as a quad along the view direction,
 * widened across the tangent of its ellipse so it reads as a radial line.
 *
 * `intensity` 0..1 fades them in (boost); `superBoost` warms them to gold.
 * Colours are HDR so the brightest cores catch a touch of bloom.
 */
import {
  Color, CustomBlending, DoubleSide, InstancedBufferAttribute, InstancedBufferGeometry, Mesh, OneFactor, OneMinusSrcAlphaFactor, PlaneGeometry,
  ShaderMaterial,
} from 'three';
import type { PerspectiveCamera } from 'three';

const VERT = /* glsl */ `
attribute vec4 aL; // angle, ellipse radius (fraction of the half screen), phase, speed
attribute float aLen;
uniform float uTime;
uniform float uTanHalf;
uniform float uAspect;
uniform float uSpan;
uniform float uNear;
varying vec2 vUv;
varying float vDepthFade;
varying float vSeed;
void main() {
  vUv = uv;
  vSeed = aL.z;
  float a = aL.x;
  // travel toward the camera: depth runs uNear+uSpan .. uNear
  float d = uNear + uSpan - mod(aL.z * uSpan + uTime * aL.w, uSpan);
  vec2 dir = vec2(cos(a), sin(a));
  vec2 tang = vec2(-dir.y, dir.x);
  vec3 c = vec3(dir.x * aL.y * uTanHalf * uAspect * d, dir.y * aL.y * uTanHalf * d, -d);
  // constant on-screen width, a fixed length in metres
  float w = 0.005 * d;
  vec3 p = c + vec3(tang * position.x * w, 0.0) + vec3(0.0, 0.0, position.y * aLen);
  // fade in from far, fade out right before passing the camera
  vDepthFade = (1.0 - smoothstep(uNear + uSpan * 0.6, uNear + uSpan, d)) * smoothstep(uNear, uNear + 2.5, d);
  gl_Position = projectionMatrix * vec4(p, 1.0);
}`;

const FRAG = /* glsl */ `
uniform vec3 uColor;
uniform vec3 uGold;
uniform vec3 uCore;
uniform float uIntensity;
uniform float uSuper;
varying vec2 vUv;
varying float vDepthFade;
varying float vSeed;
void main() {
  float across = clamp(1.0 - abs(vUv.x * 2.0 - 1.0), 0.0, 1.0);
  float along = clamp(sin(vUv.y * 3.14159), 0.0, 1.0);
  float a = pow(across, 1.3) * along * along * vDepthFade * uIntensity;
  // a few streaks per batch run hotter (they catch the bloom)
  float hot = step(0.8, fract(vSeed * 7.31));
  vec3 tint = mix(uColor, uGold, uSuper * step(0.45, fract(vSeed * 3.7)));
  // tinted body (reads on white snow and pale sky) + a bright additive core
  float core = smoothstep(0.55, 1.0, across);
  vec3 col = mix(tint, uCore, core) * (1.0 + hot * 0.8);
  float cover = a * 0.32;
  gl_FragColor = vec4(col * a * 0.6, cover);
}`;

export class SpeedLines {
  readonly mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  private level = 0;
  private superLevel = 0;

  constructor(count = 90) {
    const base = new PlaneGeometry(1, 1);
    const g = new InstancedBufferGeometry();
    g.index = base.index;
    g.setAttribute('position', base.getAttribute('position'));
    g.setAttribute('uv', base.getAttribute('uv'));
    const l = new Float32Array(count * 4);
    const len = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      // spread angles evenly with jitter; keep a quieter band at the bottom centre (the seal)
      let a = ((i + Math.random() * 0.8) / count) * Math.PI * 2;
      const bottom = Math.sin(a) < -0.6 && Math.abs(Math.cos(a)) < 0.6;
      if (bottom) a += Math.PI; // move it to the top
      l[i * 4] = a;
      l[i * 4 + 1] = 0.78 + Math.random() * 0.5;
      l[i * 4 + 2] = Math.random();
      l[i * 4 + 3] = 26 + Math.random() * 22;
      len[i] = 2.2 + Math.random() * 3.5;
    }
    g.setAttribute('aL', new InstancedBufferAttribute(l, 4));
    g.setAttribute('aLen', new InstancedBufferAttribute(len, 1));
    g.instanceCount = count;
    const m = new ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        uTime: { value: 0 },
        uTanHalf: { value: Math.tan((56 * Math.PI) / 360) },
        uAspect: { value: 16 / 9 },
        uSpan: { value: 34 },
        uNear: { value: 1.2 },
        uColor: { value: new Color('#3fcfc0') },
        uGold: { value: new Color('#f0b04a') },
        uCore: { value: new Color('#f4fffd').multiplyScalar(1.6) },
        uIntensity: { value: 0 },
        uSuper: { value: 0 },
      },
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: DoubleSide,
      // premultiplied: alpha = how much of the scene a streak covers
      blending: CustomBlending,
      blendSrc: OneFactor,
      blendDst: OneMinusSrcAlphaFactor,
    });
    this.mesh = new Mesh(g, m);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 40;
    this.mesh.visible = false;
  }

  /** Show only the first `n` streaks (quality tier). */
  setCount(n: number): void {
    const g = this.mesh.geometry;
    g.instanceCount = Math.min(n, (g.getAttribute('aLen') as InstancedBufferAttribute).count);
  }

  /** target 0..1 (boost strength), superBoost: gold tint. */
  update(dt: number, time: number, camera: PerspectiveCamera, target: number, superBoost: boolean): void {
    this.level += (target - this.level) * (1 - Math.exp(-dt * (target > this.level ? 8 : 3.5)));
    this.superLevel += ((superBoost ? 1 : 0) - this.superLevel) * (1 - Math.exp(-dt * 5));
    const u = this.mesh.material.uniforms;
    u.uTime!.value = time;
    u.uTanHalf!.value = Math.tan((camera.fov * Math.PI) / 360);
    u.uAspect!.value = camera.aspect;
    u.uIntensity!.value = this.level;
    u.uSuper!.value = this.superLevel;
    this.mesh.visible = this.level > 0.01;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
