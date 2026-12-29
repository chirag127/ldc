# Third-party notices

This document covers the third-party browser artifacts redistributed by LDC. The static build includes this document and every license file linked below. These notices do not select or grant a license for original LDC code.

## Distributed artifacts

SHA-256 values identify the exact source bytes copied into the static build; the build does not transform these artifacts.

| Static-build artifact | Source artifact | SHA-256 |
| --- | --- | --- |
| `vendor/echarts.esm.min.js` | `echarts@6.1.0/dist/echarts.esm.min.js` | `28515f26aa57f87eb1e4ed4eb446927eaf329b5f5e02b4bfd4b0264fea40d1da` |
| `vendor/oriz-theme.css` | Vendored `@chirag127/oriz-theme@0.1.0/dist/static.css` | `41508fd15c63b339c84f26c7e3e262a3cfdd671e24c3d9b6f53cfdacfa8ba6ba` |

## Apache ECharts and bundled components

The ECharts distribution is copied from the installed `echarts` package. The locally installed package versions associated with this distribution are ECharts **6.1.0**, zrender **6.1.0**, and tslib **2.3.0**.

| Component | Terms and retained notices | Original package-relative source |
| --- | --- | --- |
| Apache ECharts 6.1.0 | [Apache License 2.0 and subcomponent attribution](licenses/echarts-LICENSE); [Apache ECharts NOTICE](licenses/echarts-NOTICE) | `echarts/LICENSE`, `echarts/NOTICE` |
| Embedded d3.js portions | [BSD 3-Clause license and copyright notice](licenses/LICENSE-d3) | `echarts/licenses/LICENSE-d3` |
| zrender 6.1.0 | [BSD 3-Clause license and copyright notice](licenses/zrender-LICENSE) | `zrender/LICENSE` |
| tslib 2.3.0 | [Microsoft permission notice](licenses/tslib-LICENSE.txt) | `tslib/LICENSE.txt` |

ECharts' original license identifies d3.js portions in its tree, treemap, graph, and number utilities. The retained d3 notice identifies copyright years 2010–2016 but does not specify a d3 package version; no version is inferred here.

## Oriz theme and Tailwind CSS

The vendored stylesheet identifies its generated source as `@chirag127/oriz-theme/src/static.css`. The theme package metadata identifies **0.1.0** as its version. Its retained Tailwind banner identifies **4.3.5**, matching the `tailwindcss` package resolved from the theme checkout.

| Component | Terms and retained notices | Original package-relative source |
| --- | --- | --- |
| @chirag127/oriz-theme 0.1.0 | [MIT license, copyright 2026 Chirag Singhal](licenses/oriz-theme-LICENSE) | `@chirag127/oriz-theme/LICENSE` |
| Tailwind CSS 4.3.5 | [MIT license, copyright Tailwind Labs, Inc.](licenses/tailwindcss-LICENSE) | `tailwindcss/LICENSE` |

All files in `licenses/` are verbatim copies of the available upstream license or notice files, without substituted copyright holders or reconstructed license text. The artifact headers are retained. No required notice identified by these local upstream artifacts was unavailable.
