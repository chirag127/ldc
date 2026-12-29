# Third-party notices

This document covers the third-party browser artifacts redistributed by LDC. The static build includes this document and every license file linked below. These notices do not select or grant a license for original LDC code.

## Distributed artifacts

SHA-256 values identify the checked-in browser artifacts. The static copy step preserves their bytes. The chart runtime is reproducibly generated from `package-lock.json` by `npm run build:charts` using esbuild **0.28.2**, with production mode, ES2022 output, inline legal comments, and no source maps. Only this dependency facade is bundled; application modules remain native ESM.

| Static-build artifact | Source artifact | SHA-256 |
| --- | --- | --- |
| `vendor/echarts-runtime.mjs` | Locally bundled Apache ECharts and locked dependencies | `1149af871d2cd2ddde19c9ab8f3f5829a29a9f90ce39e51c379cc4d7ea47f29a` |
| `vendor/oriz-theme.css` | Vendored `@chirag127/oriz-theme@0.1.0/dist/static.css` | `41508fd15c63b339c84f26c7e3e262a3cfdd671e24c3d9b6f53cfdacfa8ba6ba` |

## Apache ECharts and chart dependencies

The local `vendor/echarts-runtime.mjs` facade uses Apache ECharts **6.1.0**, zrender **6.1.0**, and tslib **2.3.0** from the locked dependency graph. It registers bar, line, scatter, heatmap and boxplot charts; grid, legend, tooltip, visual map, accessibility and dataset components; and the SVG renderer. Build-only esbuild is not redistributed in the browser runtime.

| Component | Terms and retained notices | Original package-relative source |
| --- | --- | --- |
| Apache ECharts 6.1.0 | [Apache License 2.0](licenses/echarts-LICENSE); [NOTICE](licenses/echarts-NOTICE) | `echarts/LICENSE`, `echarts/NOTICE` |
| d3-derived code included in Apache ECharts | [BSD 3-Clause](licenses/echarts-d3-LICENSE) | `echarts/licenses/LICENSE-d3` |
| zrender 6.1.0 | [BSD 3-Clause](licenses/zrender-LICENSE) | `zrender/LICENSE` |
| tslib 2.3.0 | [Zero-Clause BSD](licenses/tslib-LICENSE); [copyright notice](licenses/tslib-NOTICE) | `tslib/LICENSE.txt`, `tslib/CopyrightNotice.txt` |

The browser runtime is local and self-contained; it does not fetch chart libraries from a CDN. React, ReactDOM, react-is and Recharts are no longer dependencies or distributed artifacts.

## Optional Worker dependencies

The separate protected Worker package uses Hono **5.0.6** and jose **6.3.1**. They are not included in the browser chart runtime. Their upstream MIT notices are retained in `worker/licenses/hono-LICENSE` and `worker/licenses/jose-LICENSE` for Worker redistribution.

## Oriz theme and Tailwind CSS

The vendored stylesheet identifies its generated source as `@chirag127/oriz-theme/src/static.css`. The theme package metadata identifies **0.1.0** as its version. Its retained Tailwind banner identifies **4.3.5**, matching the `tailwindcss` package resolved from the theme checkout.

| Component | Terms and retained notices | Original package-relative source |
| --- | --- | --- |
| @chirag127/oriz-theme 0.1.0 | [MIT license, copyright 2026 Chirag Singhal](licenses/oriz-theme-LICENSE) | `@chirag127/oriz-theme/LICENSE` |
| Tailwind CSS 4.3.5 | [MIT license, copyright Tailwind Labs, Inc.](licenses/tailwindcss-LICENSE) | `tailwindcss/LICENSE` |

All files in `licenses/` are verbatim copies of the available upstream license or notice files, without substituted copyright holders or reconstructed license text. The artifact headers are retained. No required notice identified by these local upstream artifacts was unavailable.
