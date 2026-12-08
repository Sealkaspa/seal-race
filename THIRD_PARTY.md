# Third-party notices

Seal Race is released under the MIT License (see `LICENSE`). It includes or depends on the third-party components
below, each under its own licence.

## Bundled files

| Component | Where | Licence | Source |
| --- | --- | --- | --- |
| Nunito (Black, Bold, ExtraBold) | `apps/seal-race-server/assets/og/*.ttf` (share cards) | SIL Open Font License 1.1 (`OFL-Nunito.txt`) | https://github.com/googlefonts/nunito |
| Basis Universal transcoder | `apps/seal-race/public/textures/basis/` | Apache-2.0 | from three.js (`examples/jsm/libs/basis`), https://github.com/BinomialLLC/basis_universal |
| rusty-kaspa WASM SDK | inside the `@kassealhq/sdk` npm package (loaded for Shop purchases and Kastle payments) | ISC (see the package's `THIRD_PARTY_NOTICES`) | https://github.com/kaspanet/rusty-kaspa |
| Kaspa logo | `apps/seal-race/public/brand/kaspa-logo*.{png,webp}`, `kaspa-mark.png`, the 3-D logo models | trademark of its owner, not licensed under MIT | https://kaspa.org |
| KasWare, Kaspire and Kastle logos | `apps/seal-race/public/brand/wallets/` | trademarks of their owners, not licensed under MIT; shown to identify the wallets | https://kasware.xyz, https://kaspire.kaslab.space, https://kastle.cc |

## Game assets

- **3D models** (`apps/seal-race/public/models*`, `apps/seal-race/assets-src`), **textures**, **2-D art** (loading
  screens, track cards, backdrops, badges, shop icons, share-card art) are Kasseal's own and are released with this
  repository under the MIT License, except the Kasseal and Kaspa names and logos, which are not licensed for reuse as
  branding (see `README.md`).
- **Audio:** there are no audio files. Every sound and the music are synthesised at runtime by the code in
  `apps/seal-race/src/audio` (MIT). The techniques follow public references: the W3C Web Audio API specification,
  R. Bristow-Johnson's Audio EQ Cookbook (biquad filters), P. Kellet's pink-noise filter, the Schroeder / Moorer
  reverberator, C. Wilson's "A Tale of Two Clocks" (lookahead scheduling) and A. Farnell's *Designing Sound*. No
  third-party audio is included.
- **Fonts in the client:** the client uses the system font stack (`ui-rounded`, `SF Pro Rounded`, `Nunito` if
  installed, then system fonts); no web font is bundled.

## npm dependencies (runtime)

Listed with `pnpm licenses list --prod`.

| Package | Version | Licence |
| --- | --- | --- |
| @babel/runtime | 7.29.10 | MIT |
| @kassealhq/sdk | 1.0.0 | MIT |
| @mediapipe/tasks-vision | 0.10.17 | Apache-2.0 |
| @monogrid/gainmap-js | 3.7.3 | MIT |
| @noble/curves | 1.9.2 | MIT |
| @noble/hashes | 1.8.0 | MIT |
| @react-spring/animated | 9.7.5 | MIT |
| @react-spring/core | 9.7.5 | MIT |
| @react-spring/rafz | 9.7.5 | MIT |
| @react-spring/shared | 9.7.5 | MIT |
| @react-spring/three | 9.7.5 | MIT |
| @react-spring/types | 9.7.5 | MIT |
| @react-three/drei | 9.122.0 | MIT |
| @react-three/fiber | 8.18.0 | MIT |
| @resvg/resvg-wasm | 2.6.2 | MPL-2.0 |
| @tweenjs/tween.js | 23.1.3 | MIT |
| @types/draco3d | 1.4.10 | MIT |
| @types/offscreencanvas | 2019.7.3 | MIT |
| @types/prop-types | 15.7.15 | MIT |
| @types/react | 18.3.31 | MIT |
| @types/react-reconciler | 0.26.7 | MIT |
| @types/react-reconciler | 0.28.9 | MIT |
| @types/stats.js | 0.17.4 | MIT |
| @types/three | 0.170.0 | MIT |
| @types/webxr | 0.5.24 | MIT |
| @use-gesture/core | 10.3.1 | MIT |
| @use-gesture/react | 10.3.1 | MIT |
| @webgpu/types | 0.1.74 | BSD-3-Clause |
| base64-js | 1.5.1 | MIT |
| bidi-js | 1.1.0 | MIT |
| buffer | 6.0.3 | MIT |
| camera-controls | 2.10.1 | MIT |
| cross-env | 7.0.3 | MIT |
| cross-spawn | 7.0.6 | MIT |
| csstype | 3.2.3 | MIT |
| detect-gpu | 5.0.70 | MIT |
| draco3d | 1.5.9 | Apache-2.0 |
| fflate | 0.6.11 | MIT |
| fflate | 0.8.3 | MIT |
| glsl-noise | 0.0.0 | MIT |
| hls.js | 1.7.4 | Apache-2.0 |
| ieee754 | 1.2.1 | BSD-3-Clause |
| immediate | 3.0.6 | MIT |
| is-promise | 2.2.2 | MIT |
| isexe | 2.0.0 | ISC |
| its-fine | 1.2.5 | MIT |
| js-tokens | 4.0.0 | MIT |
| lie | 3.3.0 | MIT |
| loose-envify | 1.4.0 | MIT |
| maath | 0.10.8 | MIT |
| meshline | 3.3.1 | MIT |
| meshoptimizer | 0.18.1 | MIT |
| n8ao | 2.1.0 | ISC |
| object-assign | 4.1.1 | MIT |
| path-key | 3.1.1 | MIT |
| postprocessing | 6.39.6 | Zlib |
| potpack | 1.0.2 | ISC |
| promise-worker-transferable | 1.0.4 | Apache-2.0 |
| prop-types | 15.8.1 | MIT |
| react | 18.3.1 | MIT |
| react-composer | 5.0.3 | MIT |
| react-dom | 18.3.1 | MIT |
| react-is | 16.13.1 | MIT |
| react-reconciler | 0.27.0 | MIT |
| react-use-measure | 2.1.7 | MIT |
| require-from-string | 2.0.2 | MIT |
| scheduler | 0.21.0 | MIT |
| scheduler | 0.23.2 | MIT |
| shebang-command | 2.0.0 | MIT |
| shebang-regex | 3.0.0 | MIT |
| stats-gl | 2.4.2 | MIT |
| stats.js | 0.17.0 | MIT |
| suspend-react | 0.1.3 | MIT |
| three | 0.170.0 | MIT |
| three-mesh-bvh | 0.7.8 | MIT |
| three-stdlib | 2.36.1 | MIT |
| troika-three-text | 0.52.5 | MIT |
| troika-three-utils | 0.52.5 | MIT |
| troika-worker-utils | 0.52.0 | MIT |
| tunnel-rat | 0.1.2 | MIT |
| use-sync-external-store | 1.7.0 | MIT |
| utility-types | 3.11.0 | MIT |
| webgl-constants | 1.1.1 | MIT |
| webgl-sdf-generator | 1.1.1 | MIT |
| which | 2.0.2 | ISC |
| ws | 8.22.0 | MIT |
| zustand | 3.7.2 | MIT |
| zustand | 4.5.7 | MIT |
| zustand | 5.1.0 | MIT |

## npm dependencies (development only)

Listed with `pnpm licenses list --dev`. These are used to build, type-check and test, and are not shipped.

| Package | Version | Licence |
| --- | --- | --- |
| @gltf-transform/core | 4.5.1 | MIT |
| @gltf-transform/extensions | 4.5.1 | MIT |
| @gltf-transform/functions | 4.5.1 | MIT |
| @img/colour | 1.1.0 | MIT |
| @oxc-project/types | 0.153.0 | MIT |
| @rolldown/pluginutils | 1.0.1 | MIT |
| @types/ndarray | 1.1.0 | MIT |
| @types/node | 22.20.5 | MIT |
| @types/react-dom | 18.3.7 | MIT |
| @types/ws | 8.18.2 | MIT |
| @vitejs/plugin-react | 6.1.2 | MIT |
| cwise-compiler | 1.1.3 | MIT |
| detect-libc | 2.1.2 | Apache-2.0 |
| fdir | 6.5.0 | MIT |
| iota-array | 1.0.0 | MIT |
| is-buffer | 1.1.6 | MIT |
| ktx-parse | 1.1.0 | MIT |
| lightningcss | 1.33.0 | MPL-2.0 |
| meshoptimizer | 1.3.0 | MIT |
| nanoid | 3.3.20 | MIT |
| ndarray | 1.1.1 | MIT |
| ndarray-lanczos | 0.3.0 | MIT |
| ndarray-ops | 1.2.2 | MIT |
| ndarray-pixels | 5.2.0 | MIT |
| picocolors | 1.1.1 | ISC |
| picomatch | 4.0.7 | MIT |
| postcss | 8.5.29 | MIT |
| property-graph | 4.1.0 | MIT |
| rolldown | 1.2.13 | MIT |
| semver | 7.8.6 | ISC |
| sharp | 0.35.6 | Apache-2.0 |
| source-map-js | 1.2.2 | BSD-3-Clause |
| tinyglobby | 0.2.17 | MIT |
| typescript | 5.9.3 | Apache-2.0 |
| undici-types | 6.21.0 | MIT |
| uniq | 1.0.1 | MIT |
| vite | 8.3.4 | MIT |
