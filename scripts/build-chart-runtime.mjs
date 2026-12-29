import { lstat, realpath, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { build } from 'esbuild';

const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const directory = path.join(root, 'vendor');
const output = path.join(directory, 'echarts-runtime.mjs');

async function inspect(filename, directory) {
  const info = await lstat(filename);
  if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile())
      || path.relative(filename, await realpath(filename)) !== '') {
    throw new Error('Unsafe chart runtime path: expected a regular, non-linked asset or directory');
  }
}

await inspect(directory, true);
try { await inspect(output, false); }
catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

// Only this dependency facade is bundled. Application modules stay native ESM.
const result = await build({
  absWorkingDir: root,
  stdin: {
    contents: `import { use } from 'echarts/core';
import { BarChart, LineChart, ScatterChart, HeatmapChart, BoxplotChart } from 'echarts/charts';
import { GridComponent, LegendComponent, TooltipComponent, VisualMapComponent,
  AriaComponent, DatasetComponent } from 'echarts/components';
import { SVGRenderer } from 'echarts/renderers';
use([BarChart, LineChart, ScatterChart, HeatmapChart, BoxplotChart, GridComponent,
  LegendComponent, TooltipComponent, VisualMapComponent, AriaComponent,
  DatasetComponent, SVGRenderer]);
export { init, dispose, getInstanceByDom, use } from 'echarts/core';`,
    resolveDir: root,
    sourcefile: 'echarts-runtime-entry.mjs',
    loader: 'js',
  },
  outfile: output,
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"' },
  minify: true,
  sourcemap: false,
  legalComments: 'inline',
  banner: { js: '/*! Local Apache ECharts runtime. See THIRD_PARTY_NOTICES.md and licenses/ for terms. */' },
  write: false,
  logLevel: 'silent',
});
await writeFile(output, result.outputFiles[0].contents);
console.log('Local Apache ECharts runtime built from locked dependencies.');
