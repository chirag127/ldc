# Third-party notices

This document covers the third-party browser artifacts redistributed by LDC. The static build includes this document and every license file linked below. These notices do not select or grant a license for original LDC code.

## Distributed artifacts

SHA-256 values identify the checked-in browser artifacts. The static copy step preserves their bytes. The chart runtime is reproducibly generated from `package-lock.json` by `npm run build:charts` using esbuild **0.28.2**, with production mode, ES2022 output, inline legal comments, and no source maps. Only this dependency facade is bundled; application modules remain native ESM.

| Static-build artifact | Source artifact | SHA-256 |
| --- | --- | --- |
| `vendor/recharts-runtime.mjs` | Locally bundled React, ReactDOM, Recharts and their locked dependencies | `d0fe5b0e7c8e6a824c504f0e513007e2776b9467613eb9b1d0f825b99c43ac33` |
| `vendor/oriz-theme.css` | Vendored `@chirag127/oriz-theme@0.1.0/dist/static.css` | `41508fd15c63b339c84f26c7e3e262a3cfdd671e24c3d9b6f53cfdacfa8ba6ba` |

## React, Recharts and chart dependencies

The runtime uses React, ReactDOM and react-is **19.3.1**, and Recharts **3.11.3**. The following verbatim upstream notices cover the locked chart dependency graph, including dependencies that may be removed by tree shaking. Build-only esbuild and TypeScript declaration packages are not redistributed in the browser runtime.

| Component | Terms and retained notices | Original package-relative source |
| --- | --- | --- |
| React 19.3.1 | [MIT](licenses/react-LICENSE) | `react/LICENSE` |
| ReactDOM 19.3.1 | [MIT](licenses/react-dom-LICENSE) | `react-dom/LICENSE` |
| react-is 19.3.1 | [MIT](licenses/react-is-LICENSE) | `react-is/LICENSE` |
| Recharts 3.11.3 | [MIT](licenses/recharts-LICENSE) | `recharts/LICENSE` |
| @reduxjs/toolkit 2.17.0 | [MIT](licenses/reduxjs-toolkit-LICENSE) | `@reduxjs/toolkit/LICENSE` |
| @reduxjs/toolkit nested reselect 5.4.0 | [MIT](licenses/reduxjs-toolkit-reselect-LICENSE) | `@reduxjs/toolkit/node_modules/reselect/LICENSE` |
| @standard-schema/spec 1.1.0 | [MIT](licenses/standard-schema-spec-LICENSE) | `@standard-schema/spec/LICENSE` |
| @standard-schema/utils 0.3.0 | [MIT](licenses/standard-schema-utils-LICENSE) | `@standard-schema/utils/LICENSE` |
| d3-array 3.2.5 | [ISC](licenses/d3-array-LICENSE) | `d3-array/LICENSE` |
| d3-color 3.1.1 | [ISC](licenses/d3-color-LICENSE) | `d3-color/LICENSE` |
| d3-ease 3.0.2 | [BSD 3-Clause](licenses/d3-ease-LICENSE) | `d3-ease/LICENSE` |
| d3-format 3.1.3 | [ISC](licenses/d3-format-LICENSE) | `d3-format/LICENSE` |
| d3-interpolate 3.0.2 | [ISC](licenses/d3-interpolate-LICENSE) | `d3-interpolate/LICENSE` |
| d3-path 3.1.1 | [ISC](licenses/d3-path-LICENSE) | `d3-path/LICENSE` |
| d3-scale 4.0.3 | [ISC](licenses/d3-scale-LICENSE) | `d3-scale/LICENSE` |
| d3-shape 3.2.1 | [ISC](licenses/d3-shape-LICENSE) | `d3-shape/LICENSE` |
| d3-time 3.1.1 | [ISC](licenses/d3-time-LICENSE) | `d3-time/LICENSE` |
| d3-time-format 4.1.1 | [ISC](licenses/d3-time-format-LICENSE) | `d3-time-format/LICENSE` |
| d3-timer 3.0.2 | [ISC](licenses/d3-timer-LICENSE) | `d3-timer/LICENSE` |
| decimal.js-light 2.5.1 | [MIT](licenses/decimal.js-light-LICENSE) | `decimal.js-light/LICENCE.md` |
| es-toolkit 1.54.0 | [MIT](licenses/es-toolkit-LICENSE); [Lodash/Underscore attribution](licenses/es-toolkit-NOTICE) | `es-toolkit/LICENSE`, `es-toolkit/NOTICE` |
| eventemitter3 5.0.4 | [MIT](licenses/eventemitter3-LICENSE) | `eventemitter3/LICENSE` |
| immer 11.2.26 | [MIT](licenses/immer-LICENSE) | `immer/LICENSE` |
| internmap 2.0.3 | [ISC](licenses/internmap-LICENSE) | `internmap/LICENSE` |
| react-redux 9.3.3 | [MIT](licenses/react-redux-LICENSE) | `react-redux/LICENSE.md` |
| redux 5.0.1 | [MIT](licenses/redux-LICENSE) | `redux/LICENSE.md` |
| redux-thunk 3.1.0 | [MIT](licenses/redux-thunk-LICENSE) | `redux-thunk/LICENSE.md` |
| reselect 5.2.0 | [MIT](licenses/reselect-LICENSE) | `reselect/LICENSE` |
| scheduler 0.28.0 | [MIT](licenses/scheduler-LICENSE) | `scheduler/LICENSE` |
| tiny-invariant 1.3.3 | [MIT](licenses/tiny-invariant-LICENSE) | `tiny-invariant/LICENSE` |
| use-sync-external-store 1.7.0 | [MIT](licenses/use-sync-external-store-LICENSE) | `use-sync-external-store/LICENSE` |
| victory-vendor 38.2.1 | [MIT, ISC and BSD 3-Clause, including bundled-component notices](licenses/victory-vendor-LICENSE) | `victory-vendor/LICENSE.txt` |

The browser runtime is local and self-contained; it does not fetch chart libraries from a CDN. Apache ECharts, zrender and tslib are no longer dependencies or distributed artifacts.

The runtime also retains the complete embedded MIT notice for code adapted from clsx **2.1.1**, including its upstream copyright attribution. That attribution is licensing information, not portfolio data.

## Optional Worker dependencies

The separate protected Worker package uses Hono **5.0.6** and jose **6.3.1**. They are not included in the browser chart runtime. Their upstream MIT notices are retained in `worker/licenses/hono-LICENSE` and `worker/licenses/jose-LICENSE` for Worker redistribution.

## Oriz theme and Tailwind CSS

The vendored stylesheet identifies its generated source as `@chirag127/oriz-theme/src/static.css`. The theme package metadata identifies **0.1.0** as its version. Its retained Tailwind banner identifies **4.3.5**, matching the `tailwindcss` package resolved from the theme checkout.

| Component | Terms and retained notices | Original package-relative source |
| --- | --- | --- |
| @chirag127/oriz-theme 0.1.0 | [MIT license, copyright 2026 Chirag Singhal](licenses/oriz-theme-LICENSE) | `@chirag127/oriz-theme/LICENSE` |
| Tailwind CSS 4.3.5 | [MIT license, copyright Tailwind Labs, Inc.](licenses/tailwindcss-LICENSE) | `tailwindcss/LICENSE` |

All files in `licenses/` are verbatim copies of the available upstream license or notice files, without substituted copyright holders or reconstructed license text. The artifact headers are retained. No required notice identified by these local upstream artifacts was unavailable.
