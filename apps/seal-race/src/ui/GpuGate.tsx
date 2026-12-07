/**
 * Machines that cannot run the game: checked in main.tsx before the game mounts (so before the lobby builds
 * its scene and before the race chunk is ever asked for).
 *
 *  - no WebGL2 (three.js needs it): a friendly full-screen message instead of a blank page and an uncaught
 *    "Error creating WebGL context";
 *  - a software renderer (SwiftShader, llvmpipe, WARP: hardware acceleration off or no GPU driver; a few fps):
 *    the same message with "Try anyway". Choosing it is remembered on this device.
 *
 * The check makes one small WebGL2 context and releases it at once. `?gpucheck=0` skips it (test harnesses
 * that run the software renderer on purpose).
 */
import { useState } from 'react';
import type { ReactNode } from 'react';
import { isSoftwareRenderer } from '../render/quality/device';

export type GpuVerdict = 'ok' | 'no-webgl2' | 'software';

const TRY_KEY = 'sealRace.softwareOk';

/** What this browser offers: WebGL2 on a GPU, WebGL2 on a software rasteriser, or no WebGL2. */
export function checkGpu(): GpuVerdict {
  if (typeof document === 'undefined') return 'ok';
  if (new URLSearchParams(location.search).get('gpucheck') === '0') return 'ok';
  let gl: WebGL2RenderingContext | null = null;
  try {
    // the same attributes the game asks for, so a context that only fails with them is caught too
    gl = document.createElement('canvas').getContext('webgl2', { powerPreference: 'high-performance', antialias: false, failIfMajorPerformanceCaveat: false });
  } catch {
    gl = null;
  }
  if (!gl) return 'no-webgl2';
  let renderer = '';
  try {
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    renderer = String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
  } catch { /* unknown: treat as a GPU */ }
  (gl.getExtension('WEBGL_lose_context') as { loseContext(): void } | null)?.loseContext();
  if (!isSoftwareRenderer(renderer)) return 'ok';
  try { if (localStorage.getItem(TRY_KEY) === '1') return 'ok'; } catch { /* private mode */ }
  return 'software';
}

/** The full-screen message; `children` (the game) mounts after "Try anyway". */
export function GpuGate({ verdict, children }: { verdict: GpuVerdict; children: ReactNode }) {
  const [go, setGo] = useState(verdict === 'ok');
  if (go) return <>{children}</>;
  const soft = verdict === 'software';
  return (
    <div className="gpu-gate" role="alertdialog" aria-labelledby="gpu-gate-title" aria-describedby="gpu-gate-text">
      <div className="gpu-gate-card glass">
        <h1 id="gpu-gate-title">{soft ? 'Seal Race will be very slow here' : 'Seal Race can’t start here'}</h1>
        <p id="gpu-gate-text">
          Your browser or computer can’t run Seal Race’s 3D graphics.
          Try Chrome or Edge with hardware acceleration on.
        </p>
        <p className="gpu-gate-how">
          {soft
            ? 'Your browser is drawing 3D without the graphics card (hardware acceleration is off, or the graphics driver is missing).'
            : 'Your browser has no WebGL 2, which the game needs.'}
          {' '}In Chrome or Edge: Settings → System → “Use graphics acceleration when available”, then restart the browser.
        </p>
        {soft && (
          <div className="gpu-gate-actions">
            <button
              type="button"
              className="btn"
              onClick={() => {
                try { localStorage.setItem(TRY_KEY, '1'); } catch { /* private mode */ }
                setGo(true);
              }}
            >
              Try anyway
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
