import { el, append, table, panel, notice } from './dom.mjs';

const first = (value) => Array.isArray(value) ? value[0] : value;
const pointValue = (point) => point !== null && typeof point === 'object' && !Array.isArray(point) ? point.value : point;
const categoryValue = (category) => category !== null && typeof category === 'object' ? category.value : category;
const colors = ['--primary', '--tone-emerald-foreground', '--tone-violet-foreground', '--tone-amber-foreground', '--tone-rose-foreground'].map((name) => `var(${name})`);
let runtimePromise;

// Keys are positional rather than series names: repeated display names must not
// overwrite each other, and missing values must never become zero-valued bars.
export function convertChartOption(option) {
  const source = Array.isArray(option.series) ? option.series : option.series ? [option.series] : [];
  const xAxis = first(option.xAxis) || {};
  const yAxis = first(option.yAxis) || {};
  const horizontal = !(xAxis.type === 'category' || Array.isArray(xAxis.data)) && (yAxis.type === 'category' || Array.isArray(yAxis.data));
  const categoryAxis = horizontal ? yAxis : xAxis;
  const valueAxis = horizontal ? xAxis : yAxis;
  const categories = categoryAxis.data || [];
  const length = source.reduce((count, item) => Math.max(count, item.data?.length || 0), categories.length);
  const series = source.map((item, index) => ({
    key: `value${index}`,
    name: item.name || item.type || `Series ${index + 1}`,
    stackId: item.stack === undefined || item.stack === null || item.stack === '' ? undefined : String(item.stack),
    maxBarSize: item.barMaxWidth,
  }));
  const data = Array.from({ length }, (_, index) => {
    const namedPoint = source.find((item) => item.data?.[index]?.name !== undefined)?.data[index];
    const coordinates = source.map((item) => pointValue(item.data?.[index])).find(Array.isArray);
    const category = index < categories.length ? categoryValue(categories[index]) : namedPoint?.name ?? coordinates?.[horizontal ? 1 : 0] ?? index + 1;
    const row = { category };
    source.forEach((item, seriesIndex) => {
      const point = pointValue(item.data?.[index]);
      const value = Array.isArray(point) ? point[point.length === 1 ? 0 : horizontal ? 0 : 1] : point;
      row[series[seriesIndex].key] = Number.isFinite(value) ? value : null;
    });
    return row;
  });
  return { data, series, layout: horizontal ? 'vertical' : 'horizontal', categoryAxis, valueAxis, legend: first(option.legend)?.show !== false };
}

function chartElement(runtime, model) {
  const { React, ResponsiveContainer, BarChart, Bar, CartesianGrid, XAxis, YAxis, Legend, ReferenceLine } = runtime;
  const h = React.createElement;
  const horizontal = model.layout === 'vertical';
  const tick = { fill: 'var(--muted-foreground)', fontSize: '.75rem', fontFamily: 'inherit' };
  const axis = { tick, axisLine: { stroke: 'var(--border)' }, tickLine: false };
  const rotation = horizontal ? 0 : -(model.categoryAxis.axisLabel?.rotate || 0);
  const category = {
    ...axis, type: 'category', dataKey: 'category',
    tickFormatter: (value) => value == null ? 'Not available' : String(value),
    ...(horizontal ? { width: 100 } : { height: rotation ? 58 : 38, angle: rotation, textAnchor: rotation ? 'end' : 'middle', minTickGap: 12 }),
  };
  const value = {
    ...axis, type: 'number', domain: [(minimum) => Math.min(0, minimum), (maximum) => Math.max(0, maximum)],
    allowDecimals: model.valueAxis.minInterval !== 1,
    ...(horizontal ? {} : { width: 60 }),
  };
  return h(ResponsiveContainer, { width: '100%', height: '100%', minWidth: 0 },
    h(BarChart, {
      data: model.data, layout: model.layout, stackOffset: 'sign',
      margin: { top: 8, right: 12, bottom: 0, left: 0 },
      barCategoryGap: '20%', barGap: 2, accessibilityLayer: false,
    },
    h(CartesianGrid, { stroke: 'var(--border)', strokeDasharray: '3 3', horizontal: !horizontal, vertical: horizontal }),
    h(XAxis, horizontal ? value : category),
    h(YAxis, horizontal ? category : value),
    h(ReferenceLine, { [horizontal ? 'x' : 'y']: 0, stroke: 'var(--muted-foreground)' }),
    model.legend && h(Legend, { verticalAlign: 'top', iconSize: 8, wrapperStyle: { fontSize: '.75rem', color: 'var(--foreground)', paddingBottom: '.25rem' } }),
    ...model.series.map((item, index) => h(Bar, {
      key: item.key, dataKey: item.key, name: item.name,
      stackId: item.stackId, maxBarSize: item.maxBarSize || 36,
      fill: colors[index % colors.length], isAnimationActive: false,
    })),
    ));
}

function chartTable(option, title) {
  const series = Array.isArray(option.series) ? option.series : option.series ? [option.series] : [];
  const xAxis = Array.isArray(option.xAxis) ? option.xAxis[0] : option.xAxis;
  const yAxis = Array.isArray(option.yAxis) ? option.yAxis[0] : option.yAxis;
  const categories = xAxis?.type === 'category' || xAxis?.data ? xAxis.data : yAxis?.data;
  const rows = [];
  for (const item of series) {
    (item.data || []).forEach((point, index) => {
      const object = point !== null && typeof point === 'object' && !Array.isArray(point);
      const label = object && point.name !== undefined ? point.name : categories?.[index] ?? index + 1;
      rows.push([item.name || item.type || 'Series', label, object ? point.value : point]);
    });
  }
  if (rows.length) return table(['Series', 'Category / point', 'Value (coordinates in order)'], rows, `${title} — underlying plotted values`);
  const dataset = Array.isArray(option.dataset) ? option.dataset[0] : option.dataset;
  if (dataset?.source?.length) {
    const source = dataset.source;
    if (Array.isArray(source[0])) {
      const hasHeader = dataset.sourceHeader === true || (dataset.sourceHeader !== false && source[0].every((v) => typeof v === 'string'));
      const headers = hasHeader ? source[0] : source[0].map((_, i) => `Dimension ${i + 1}`);
      return table(headers, hasHeader ? source.slice(1) : source, `${title} — underlying dataset`);
    }
    const keys = Object.keys(source[0]);
    return table(keys, source.map((row) => keys.map((key) => row[key])), `${title} — underlying dataset`);
  }
  return el('p', 'muted', 'No plotted values are available.');
}

export function createCharts() {
  let jobs = [];
  let roots = [];
  let version = 0;
  const frames = new Set();
  const preferredScheme = matchMedia('(prefers-color-scheme: dark)');
  let listening = false;
  function applyScheme() {
    document.documentElement.classList.toggle('dark', preferredScheme.matches);
  }
  function activateScheme() {
    applyScheme();
    if (!listening) {
      preferredScheme.addEventListener('change', applyScheme);
      listening = true;
    }
  }
  activateScheme();

  function dispose() {
    version++;
    jobs = [];
    for (const frame of frames) cancelAnimationFrame(frame);
    frames.clear();
    for (const root of roots) root.unmount();
    roots = [];
    preferredScheme.removeEventListener('change', applyScheme);
    listening = false;
  }
  function chartPanel(chart) {
    activateScheme();
    const p = panel(chart.title, chart.description);
    if (chart.unavailableReason) {
      p.append(notice(chart.unavailableReason, true));
      return p;
    }
    const container = el('div', 'chart');
    container.setAttribute('role', 'img');
    container.setAttribute('aria-label', `${chart.title}. Equivalent values are in the table below.`);
    p.append(container);
    p.append(append(el('details', 'chart-table'), el('summary', '', 'View accessible data table'), chartTable(chart.option, chart.title)));
    jobs.push({ container, model: convertChartOption(chart.option) });
    return p;
  }
  function flush() {
    if (!jobs.length) return;
    const scheduledVersion = version;
    const scheduledJobs = jobs;
    jobs = [];
    const frame = requestAnimationFrame(async () => {
      frames.delete(frame);
      if (scheduledVersion !== version) return;
      runtimePromise ??= import('/vendor/recharts-runtime.mjs');
      const runtime = await runtimePromise;
      if (scheduledVersion !== version) return;
      for (const { container, model } of scheduledJobs) {
        if (!container.isConnected) continue;
        const root = runtime.createRoot(container);
        roots.push(root);
        root.render(chartElement(runtime, model));
      }
    });
    frames.add(frame);
  }
  return { chartPanel, dispose, flush };
}
