import { el, append, table, panel, notice } from './dom.mjs';

const first = (value) => Array.isArray(value) ? value[0] : value;
const pointValue = (point) => point !== null && typeof point === 'object' && !Array.isArray(point) ? point.value : point;
const categoryValue = (category) => category !== null && typeof category === 'object' ? category.value : category;
const colors = ['--primary', '--tone-emerald-foreground', '--tone-violet-foreground', '--tone-amber-foreground', '--tone-rose-foreground'].map((name) => `var(${name})`);
let runtimePromise;
const axisNumber = new Intl.NumberFormat('en', { notation: 'compact', maximumSignificantDigits: 4 });

export function formatAxisTick(value) {
  if (!Number.isFinite(value)) return 'Not available';
  if (value === 0) return '0';
  const magnitude = Math.abs(value);
  return magnitude < 0.001 || magnitude >= 1e15 ? value.toExponential(2) : axisNumber.format(value);
}

const exactValue = (value) => Array.isArray(value) ? value.map(exactValue) : typeof value === 'number' ? Number.isFinite(value) ? String(value) : null : value;
const labelValue = (value) => value == null ? 'Not available' : String(value);
const shortLabel = (value) => labelValue(value).length > 14 ? `${labelValue(value).slice(0, 13)}…` : labelValue(value);

export function convertChartVisual(visual) {
  if (visual.kind === 'heatmap') {
    const xLabels = (visual.xLabels || []).map(labelValue);
    const yLabels = (visual.yLabels || []).map(labelValue);
    const cells = (visual.cells || []).filter((cell) => Number.isInteger(cell.x) && cell.x >= 0 && cell.x < xLabels.length
      && Number.isInteger(cell.y) && cell.y >= 0 && cell.y < yLabels.length).map((cell) => ({
      x: cell.x, y: cell.y, value: Number.isFinite(cell.value) ? cell.value : null,
      count: Number.isFinite(cell.count) && cell.count >= 0 ? cell.count : null,
    }));
    const magnitude = cells.reduce((max, cell) => Math.max(max, Math.abs(cell.value ?? 0)), 0);
    return { kind: 'heatmap', xLabels, yLabels, cells, magnitude, unit: visual.unit || '' };
  }
  const groups = (visual.groups || []).map((group) => {
    const values = [group.min, group.q1, group.median, group.q3, group.max];
    const valid = values.every(Number.isFinite) && values.every((value, index) => index === 0 || value >= values[index - 1]);
    return { label: labelValue(group.label), min: valid ? group.min : null, q1: valid ? group.q1 : null,
      median: valid ? group.median : null, q3: valid ? group.q3 : null, max: valid ? group.max : null,
      count: Number.isFinite(group.count) && group.count >= 0 ? group.count : null };
  });
  let minimum = Infinity;
  let maximum = -Infinity;
  for (const group of groups) {
    if (group.min === null) continue;
    minimum = Math.min(minimum, group.min);
    maximum = Math.max(maximum, group.max);
  }
  return { kind: 'box', groups, domain: minimum === Infinity ? [0, 1] : [minimum, maximum], unit: visual.unit || '' };
}

// Keys are positional rather than series names: repeated display names must not
// overwrite each other, and missing values must never become zero-valued bars.
export function convertChartOption(option = {}) {
  const source = Array.isArray(option.series) ? option.series : option.series ? [option.series] : [];
  const xAxis = first(option.xAxis) || {};
  const yAxis = first(option.yAxis) || {};
  const horizontal = !(xAxis.type === 'category' || Array.isArray(xAxis.data)) && (yAxis.type === 'category' || Array.isArray(yAxis.data));
  const categoryAxis = horizontal ? yAxis : xAxis;
  const valueAxis = horizontal ? xAxis : yAxis;
  if (source.length && source.every((item) => item.type === 'scatter')) {
    let maximumCount = 0;
    let density = false;
    const series = source.map((item, index) => ({ key: `value${index}`, type: 'scatter', name: item.name || `Series ${index + 1}`,
      data: (item.data || []).flatMap((point) => {
        const coordinates = pointValue(point);
        if (!Array.isArray(coordinates) || !Number.isFinite(coordinates[0]) || !Number.isFinite(coordinates[1])) return [];
        const row = { x: coordinates[0], y: coordinates[1] };
        if (coordinates.length > 2) {
          density = true;
          row.count = Number.isSafeInteger(coordinates[2]) && coordinates[2] >= 0 ? coordinates[2] : null;
          maximumCount = Math.max(maximumCount, row.count ?? 0);
        }
        return [row];
      }) }));
    return { kind: 'scatter', xAxis, yAxis, legend: first(option.legend)?.show !== false, series, density, maximumCount };
  }
  if (xAxis.type === 'value' && !horizontal && source.length && source.every((item) => item.type === 'line')) {
    return { kind: 'line', numeric: true, layout: 'horizontal', categoryAxis: xAxis, valueAxis: yAxis,
      legend: first(option.legend)?.show !== false,
      series: source.map((item, index) => ({
        key: `value${index}`, type: 'line', name: item.name || `Series ${index + 1}`,
        interpolation: item.step === 'end' ? 'stepAfter' : 'linear',
        data: (item.data || []).map((point) => {
          const coordinates = pointValue(point);
          const x = Array.isArray(coordinates) && Number.isFinite(coordinates[0]) ? coordinates[0] : null;
          const y = x !== null && Number.isFinite(coordinates[1]) ? coordinates[1] : null;
          return { x, [`value${index}`]: y };
        }),
      })) };
  }
  const categories = categoryAxis.data || [];
  const length = source.reduce((count, item) => Math.max(count, item.data?.length || 0), categories.length);
  const series = source.map((item, index) => ({
    key: `value${index}`,
    type: item.type === 'line' ? 'line' : 'bar',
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
  const kind = series.every((item) => item.type === 'line') ? 'line' : series.some((item) => item.type === 'line') ? 'composed' : 'bar';
  return { kind, data, series, layout: horizontal ? 'vertical' : 'horizontal', categoryAxis, valueAxis, legend: first(option.legend)?.show !== false };
}

function visualElement(React, model) {
  const h = React.createElement;
  const text = { fill: 'var(--muted-foreground)', fontSize: 10, fontFamily: 'inherit' };
  const left = 70;
  const top = 12;
  const width = 275;
  const height = 145;
  const children = [];
  if (model.kind === 'heatmap') {
    const cellWidth = width / Math.max(1, model.xLabels.length);
    const cellHeight = height / Math.max(1, model.yLabels.length);
    children.push(h('rect', { key: 'background', x: left, y: top, width, height, fill: 'var(--muted)' }));
    for (const [index, cell] of model.cells.entries()) {
      const value = cell.value === null ? 'Not available' : `${cell.value}${model.unit ? ` ${model.unit}` : ''}`;
      children.push(h('rect', { key: `cell${index}`, x: left + cell.x * cellWidth, y: top + cell.y * cellHeight,
        width: cellWidth, height: cellHeight, stroke: 'var(--background)', strokeWidth: 0.5,
        fill: cell.value === null ? 'var(--muted)' : cell.value < 0 ? 'var(--tone-rose-foreground)' : 'var(--primary)',
        fillOpacity: cell.value === null ? 1 : 0.18 + 0.82 * (model.magnitude ? Math.abs(cell.value) / model.magnitude : 0),
      }, h('title', null, `${model.xLabels[cell.x]} / ${model.yLabels[cell.y]}: ${value}; count ${cell.count ?? 'Not available'}`)));
    }
    const xStep = Math.max(1, Math.ceil(model.xLabels.length / 8));
    const yStep = Math.max(1, Math.ceil(model.yLabels.length / 10));
    model.xLabels.forEach((label, index) => {
      if (index % xStep) return;
      const x = left + (index + 0.5) * cellWidth;
      children.push(h('text', { ...text, key: `x${index}`, x, y: top + height + 10, textAnchor: 'end', transform: `rotate(-40 ${x} ${top + height + 10})` }, h('title', null, label), shortLabel(label)));
    });
    model.yLabels.forEach((label, index) => {
      if (index % yStep) return;
      children.push(h('text', { ...text, key: `y${index}`, x: left - 5, y: top + (index + 0.5) * cellHeight, dominantBaseline: 'middle', textAnchor: 'end' }, h('title', null, label), shortLabel(label)));
    });
    children.push(h('text', { ...text, key: 'scale', x: left, y: 215 }, `Intensity: 0–${formatAxisTick(model.magnitude)}${model.unit ? ` ${model.unit}` : ''}; rose = negative`));
  } else {
    const [minimum, maximum] = model.domain;
    // Normalize before subtraction to handle both extreme and subnormal domains.
    const magnitude = Math.max(Math.abs(minimum), Math.abs(maximum));
    const fraction = (value) => minimum === maximum ? 0.5 : (value / magnitude - minimum / magnitude) / (maximum / magnitude - minimum / magnitude);
    const y = (value) => top + height * (1 - fraction(value));
    for (let index = 0; index <= 4; index++) {
      const value = minimum * (1 - index / 4) + maximum * (index / 4);
      const position = minimum === maximum ? top + height / 2 : y(value);
      if (minimum === maximum && index !== 2) continue;
      children.push(h('line', { key: `grid${index}`, x1: left, x2: left + width, y1: position, y2: position, stroke: 'var(--border)' }));
      children.push(h('text', { ...text, key: `tick${index}`, x: left - 5, y: position, dominantBaseline: 'middle', textAnchor: 'end' }, formatAxisTick(value)));
    }
    const spacing = width / Math.max(1, model.groups.length);
    const half = Math.min(18, spacing * 0.3);
    const labelStep = Math.max(1, Math.ceil(model.groups.length / 8));
    model.groups.forEach((group, index) => {
      const x = left + (index + 0.5) * spacing;
      if (index % labelStep === 0) children.push(h('text', { ...text, key: `label${index}`, x, y: top + height + 12, textAnchor: 'end', transform: `rotate(-40 ${x} ${top + height + 12})` }, h('title', null, group.label), shortLabel(group.label)));
      if (group.min === null) return;
      const line = (key, x1, x2, value) => h('line', { key, x1, x2, y1: y(value), y2: y(value), stroke: 'var(--primary)', strokeWidth: 1.5 });
      children.push(h('g', { key: `box${index}` },
        h('title', null, `${group.label}: min ${group.min}, Q1 ${group.q1}, median ${group.median}, Q3 ${group.q3}, max ${group.max}${model.unit ? ` ${model.unit}` : ''}; count ${group.count ?? 'Not available'}`),
        h('line', { x1: x, x2: x, y1: y(group.min), y2: y(group.max), stroke: 'var(--primary)' }),
        line('min', x - half / 2, x + half / 2, group.min), line('max', x - half / 2, x + half / 2, group.max),
        h('rect', { x: x - half, y: y(group.q3), width: half * 2, height: y(group.q1) - y(group.q3), fill: 'var(--primary)', fillOpacity: 0.2, stroke: 'var(--primary)' }),
        line('median', x - half, x + half, group.median)));
    });
    children.push(h('text', { ...text, key: 'unit', x: left, y: 215 }, model.unit));
  }
  return h('svg', { width: '100%', height: '100%', viewBox: '0 0 360 220', preserveAspectRatio: 'xMidYMid meet', 'aria-hidden': true }, ...children);
}

export function chartElement(runtime, model) {
  const { React, ResponsiveContainer, BarChart, Bar, LineChart, Line, ScatterChart, Scatter, ComposedChart, CartesianGrid, XAxis, YAxis, Legend, ReferenceLine } = runtime;
  if (model.kind === 'heatmap' || model.kind === 'box') return visualElement(React, model);
  const h = React.createElement;
  const horizontal = model.layout === 'vertical';
  const tick = { fill: 'var(--muted-foreground)', fontSize: '.75rem', fontFamily: 'inherit' };
  const axis = { tick, axisLine: { stroke: 'var(--border)' }, tickLine: false };
  const valueAxis = (source, extra = {}) => ({ ...axis, type: 'number', tickFormatter: formatAxisTick,
    domain: [(minimum) => Math.min(0, minimum), (maximum) => Math.max(0, maximum)],
    allowDecimals: source.minInterval !== 1, name: source.name, ...extra });
  const legend = model.legend && h(Legend, { verticalAlign: 'top', iconSize: 8, wrapperStyle: { fontSize: '.75rem', color: 'var(--foreground)', paddingBottom: '.25rem' } });
  if (model.kind === 'scatter') {
    return h(ResponsiveContainer, { width: '100%', height: '100%', minWidth: 0 },
      h(ScatterChart, { margin: { top: 8, right: 12, bottom: 12, left: 0 }, accessibilityLayer: false },
        h(CartesianGrid, { stroke: 'var(--border)', strokeDasharray: '3 3' }),
        h(XAxis, valueAxis(model.xAxis, { dataKey: 'x', height: 42, label: model.xAxis.name ? { value: model.xAxis.name, position: 'insideBottom', offset: -8, fill: 'var(--muted-foreground)', fontSize: 10 } : undefined })),
        h(YAxis, valueAxis(model.yAxis, { dataKey: 'y', width: 60, label: model.yAxis.name ? { value: model.yAxis.name, angle: -90, position: 'insideLeft', fill: 'var(--muted-foreground)', fontSize: 10 } : undefined })),
        legend, ...model.series.map((item, index) => h(Scatter, { key: item.key, name: item.name, data: item.data, fill: colors[index % colors.length], isAnimationActive: false,
          shape: model.density ? ({ cx, cy, payload }) => {
            const count = payload.count;
            const r = count === 0 ? 0 : count > 0 && model.maximumCount > 1 ? Math.sqrt(9 + 135 * Math.log(count) / Math.log(model.maximumCount)) : 3;
            return h('circle', { cx, cy, r, fill: count == null ? 'none' : colors[index % colors.length], stroke: colors[index % colors.length] },
              h('title', null, `X ${payload.x}; Y ${payload.y}; matched loans ${count ?? 'Not available'}`));
          } : undefined,
        }))));
  }
  const rotation = horizontal ? 0 : -(model.categoryAxis.axisLabel?.rotate || 0);
  const category = {
    ...axis, type: 'category', dataKey: 'category', allowDuplicatedCategory: true,
    tickFormatter: labelValue,
    ...(horizontal ? { width: 100 } : { height: rotation ? 58 : 38, angle: rotation, textAnchor: rotation ? 'end' : 'middle', minTickGap: 12 }),
  };
  const value = valueAxis(model.valueAxis, horizontal ? {} : { width: 60 });
  const Chart = model.kind === 'line' ? LineChart : model.kind === 'composed' ? ComposedChart : BarChart;
  return h(ResponsiveContainer, { width: '100%', height: '100%', minWidth: 0 },
    h(Chart, {
      data: model.data, layout: model.layout, stackOffset: 'sign',
      margin: { top: 8, right: 12, bottom: 0, left: 0 },
      barCategoryGap: '20%', barGap: 2, accessibilityLayer: false,
    },
    h(CartesianGrid, { stroke: 'var(--border)', strokeDasharray: '3 3', horizontal: !horizontal, vertical: horizontal }),
    h(XAxis, model.numeric ? valueAxis(model.categoryAxis, { dataKey: 'x', height: 38 }) : horizontal ? value : category),
    h(YAxis, horizontal ? category : value),
    h(ReferenceLine, { [horizontal ? 'x' : 'y']: 0, stroke: 'var(--muted-foreground)' }),
    legend,
    ...model.series.map((item, index) => item.type === 'line' ? h(Line, {
      key: item.key, dataKey: item.key, name: item.name, data: item.data, type: item.interpolation || 'linear', connectNulls: false,
      stroke: colors[index % colors.length], strokeWidth: 2, dot: { r: 2 }, activeDot: false, isAnimationActive: false,
    }) : h(Bar, {
      key: item.key, dataKey: item.key, name: item.name,
      stackId: item.stackId, maxBarSize: item.maxBarSize || 36,
      fill: colors[index % colors.length], isAnimationActive: false,
    })),
    ));
}

function chartTable(option = {}, title, supplied, coverage, coverageLabel = 'Present / matched') {
  if (supplied) return table(supplied.headers, supplied.rows.map((row) => row.map(exactValue)), `${title} — underlying plotted values`);
  const series = Array.isArray(option.series) ? option.series : option.series ? [option.series] : [];
  const xAxis = Array.isArray(option.xAxis) ? option.xAxis[0] : option.xAxis;
  const yAxis = Array.isArray(option.yAxis) ? option.yAxis[0] : option.yAxis;
  const categories = xAxis?.type === 'category' || xAxis?.data ? xAxis.data : yAxis?.data;
  const rows = [];
  for (const item of series) {
    (item.data || []).forEach((point, index) => {
      const object = point !== null && typeof point === 'object' && !Array.isArray(point);
      const label = object && point.name !== undefined ? point.name : categories?.[index] ?? index + 1;
      const row = [item.name || item.type || 'Series', categoryValue(label), exactValue(object ? point.value : point)];
      if (coverage) {
        const counts = coverage[index]?.group === categoryValue(label) ? coverage[index] : undefined;
        const present = counts?.present;
        const total = counts?.total;
        row.push(exactValue(present ?? null), exactValue(total ?? null), Number.isFinite(present) && Number.isFinite(total) ? exactValue(total - present) : null);
      }
      rows.push(row);
    });
  }
  if (rows.length) return table(['Series', 'Category / point', 'Value (coordinates in order)', ...(coverage ? [coverageLabel, 'Total loans', 'Missing / excluded'] : [])], rows, `${title} — underlying plotted values`);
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
      if (chart.coverage) p.append(append(el('details', 'chart-table'), el('summary', '', 'View accessible data table'), chartTable(chart.option, chart.title, chart.table, chart.coverage, chart.coverageLabel)));
      return p;
    }
    const container = el('div', 'chart');
    container.style.height = '220px';
    container.setAttribute('role', 'img');
    container.setAttribute('aria-label', `${chart.title}. Equivalent values are in the table below.`);
    p.append(container);
    const model = chart.visual ? convertChartVisual(chart.visual) : convertChartOption(chart.option);
    if (model.density) p.append(el('p', 'muted', `Density size: circle area increases logarithmically with matched-loan count; radius 3 px at 1 loan${model.maximumCount > 1 ? ` and 12 px at ${model.maximumCount} loans (chart maximum)` : ''}. Zero counts have zero area; unavailable counts are hollow. Exact counts and ranges are in the table.`));
    p.append(append(el('details', 'chart-table'), el('summary', '', 'View accessible data table'), chartTable(chart.option, chart.title, chart.table, chart.coverage, chart.coverageLabel)));
    jobs.push({ container, model });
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
