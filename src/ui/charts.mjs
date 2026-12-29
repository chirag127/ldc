import { el, append, table, panel, notice } from './dom.mjs';

const first = (value) => Array.isArray(value) ? value[0] : value;
const pointValue = (point) => point !== null && typeof point === 'object' && !Array.isArray(point) ? point.value : point;
const categoryValue = (category) => category !== null && typeof category === 'object' ? category.value : category;
const axisNumber = new Intl.NumberFormat('en', { notation: 'compact', maximumSignificantDigits: 4 });
const exactValue = (value) => Array.isArray(value) ? value.map(exactValue) : typeof value === 'number' ? Number.isFinite(value) ? String(value) : null : value;
const labelValue = (value) => value == null ? 'Not available' : String(value);
const tooltipText = (value) => labelValue(value).replaceAll('{', '｛').replaceAll('}', '｝');
const finiteValue = (value) => Number.isFinite(value) ? value : null;
const colorNames = ['--primary', '--tone-emerald-foreground', '--tone-violet-foreground', '--tone-amber-foreground', '--tone-rose-foreground'];
let runtimePromise;
const loadLocalRuntime = () => runtimePromise ??= import('/vendor/echarts-runtime.mjs');

export function formatAxisTick(value) {
  if (!Number.isFinite(value)) return 'Not available';
  if (value === 0) return '0';
  const magnitude = Math.abs(value);
  return magnitude < 0.001 || magnitude >= 1e15 ? value.toExponential(2) : axisNumber.format(value);
}

function themeColors() {
  const style = getComputedStyle(document.documentElement);
  const color = (name) => style.getPropertyValue(name).trim();
  return { palette: colorNames.map(color), foreground: color('--foreground'), mutedForeground: color('--muted-foreground'),
    border: color('--border'), background: color('--background'), muted: color('--muted'), font: style.fontFamily };
}

function axis(source, theme, categories) {
  const category = categories !== undefined;
  return { type: category ? 'category' : 'value', data: categories, name: typeof source.name === 'string' ? source.name : '',
    nameTextStyle: { color: theme.mutedForeground, fontSize: 10 },
    minInterval: source.minInterval === 1 ? 1 : undefined,
    min: Number.isFinite(source.min) ? source.min : undefined, max: Number.isFinite(source.max) ? source.max : undefined,
    axisLine: { lineStyle: { color: theme.border } }, axisTick: { show: false },
    axisLabel: { color: theme.mutedForeground, fontSize: 10, hideOverlap: true,
      rotate: category && Number.isFinite(source.axisLabel?.rotate) ? source.axisLabel.rotate : 0,
      formatter: category ? labelValue : formatAxisTick },
    splitLine: { show: !category, lineStyle: { color: theme.border, type: 'dashed' } } };
}

function baseOption(theme) {
  return { animation: false, color: theme.palette, backgroundColor: 'transparent',
    textStyle: { color: theme.foreground, fontFamily: theme.font },
    // The surrounding figure and exact table are the accessible representation.
    aria: { enabled: false },
    grid: { left: 8, right: 14, top: 32, bottom: 18, containLabel: true },
    legend: { show: true, type: 'plain', selectedMode: false, top: 0, itemWidth: 10, itemHeight: 8,
      textStyle: { color: theme.foreground, fontSize: 10 } },
    tooltip: { renderMode: 'richText', confine: true, trigger: 'item', backgroundColor: theme.background,
      borderColor: theme.border, textStyle: { color: theme.foreground, fontSize: 11 },
      formatter: (params) => `${tooltipText(params.seriesName)}\n${tooltipText(params.name)}: ${Array.isArray(params.value) ? params.value.map(tooltipText).join(' · ') : tooltipText(params.value)}` } };
}

function densityInfo(option = {}) {
  const source = Array.isArray(option.series) ? option.series : option.series ? [option.series] : [];
  let density = false;
  let maximum = 0;
  for (const item of source) {
    if (item.type !== 'scatter') continue;
    for (const point of item.data || []) {
      const values = pointValue(point);
      if (!Array.isArray(values) || !Number.isFinite(values[0]) || !Number.isFinite(values[1]) || values.length < 3) continue;
      density = true;
      if (Number.isSafeInteger(values[2]) && values[2] >= 0) maximum = Math.max(maximum, values[2]);
    }
  }
  return { density, maximum };
}

function chartOption(chart, theme) {
  const result = baseOption(theme);
  if (chart.visual) {
    const visual = chart.visual;
    result.legend.show = false;
    if (visual.kind === 'heatmap') {
      const x = (visual.xLabels || []).map(labelValue);
      const y = (visual.yLabels || []).map(labelValue);
      let magnitude = 0;
      const data = (visual.cells || []).filter(cell => Number.isInteger(cell.x) && cell.x >= 0 && cell.x < x.length
        && Number.isInteger(cell.y) && cell.y >= 0 && cell.y < y.length).map(cell => {
        const value = finiteValue(cell.value);
        if (value !== null) magnitude = Math.max(magnitude, Math.abs(value));
        return [cell.x, cell.y, value, Number.isFinite(cell.count) && cell.count >= 0 ? cell.count : null];
      });
      result.xAxis = axis({ axisLabel: { rotate: 35 } }, theme, x);
      result.yAxis = axis({}, theme, y);
      result.grid.backgroundColor = theme.muted;
      result.grid.show = true;
      result.grid.borderWidth = 0;
      result.grid.bottom = 42;
      result.visualMap = { type: 'continuous', min: -magnitude || -1, max: magnitude || 1, dimension: 2,
        seriesIndex: 0, orient: 'horizontal', left: 'center', bottom: 0, itemWidth: 8, itemHeight: 100,
        calculable: false, precision: 3, textStyle: { color: theme.mutedForeground, fontSize: 9 },
        inRange: { color: [theme.palette[4], theme.background, theme.palette[0]] } };
      result.series = [{ id: 'heatmap', type: 'heatmap', data, progressive: 0,
        itemStyle: { borderColor: theme.background, borderWidth: 0.5 } }];
      result.tooltip.formatter = ({ value }) => `${tooltipText(x[value[0]])} / ${tooltipText(y[value[1]])}\n${tooltipText(value[2])}${visual.unit ? ` ${tooltipText(visual.unit)}` : ''}; count ${tooltipText(value[3])}`;
      return result;
    }
    const groups = visual.groups || [];
    result.xAxis = axis({ axisLabel: { rotate: 35 } }, theme, groups.map(group => labelValue(group.label)));
    result.yAxis = axis({ name: visual.unit || '' }, theme);
    result.series = [{ id: 'boxplot', type: 'boxplot', boxWidth: [4, 36],
      itemStyle: { color: theme.muted, borderColor: theme.palette[0] },
      data: groups.map(group => {
        const values = [group.min, group.q1, group.median, group.q3, group.max];
        const valid = values.every(Number.isFinite) && values.every((value, index) => index === 0 || value >= values[index - 1]);
        return valid ? values : [null, null, null, null, null];
      }) }];
    result.tooltip.formatter = ({ dataIndex }) => {
      const group = groups[dataIndex];
      const values = result.series[0].data[dataIndex];
      return `${tooltipText(group.label)}\n${['Min', 'Q1', 'Median', 'Q3', 'Max'].map((name, index) => `${name} ${tooltipText(values[index])}`).join('; ')}${visual.unit ? ` ${tooltipText(visual.unit)}` : ''}\nCount ${tooltipText(Number.isFinite(group.count) && group.count >= 0 ? group.count : null)}`;
    };
    return result;
  }
  const option = chart.option || {};
  const source = Array.isArray(option.series) ? option.series : option.series ? [option.series] : [];
  const x = first(option.xAxis) || {};
  const y = first(option.yAxis) || {};
  result.legend.show = first(option.legend)?.show !== false;
  const horizontal = !(x.type === 'category' || Array.isArray(x.data)) && (y.type === 'category' || Array.isArray(y.data));
  const numeric = !horizontal && x.type === 'value' && source.every(item => item.type === 'line' || item.type === 'scatter');
  const scatter = source.length > 0 && source.every(item => item.type === 'scatter');
  const categoryAxis = horizontal ? y : x;
  const categories = categoryAxis.data || [];
  const length = source.reduce((count, item) => Math.max(count, item.data?.length || 0), categories.length);
  const labels = numeric || scatter ? undefined : Array.from({ length }, (_, index) => {
    const named = source.find(item => item.data?.[index]?.name !== undefined)?.data[index];
    const coordinates = source.map(item => pointValue(item.data?.[index])).find(Array.isArray);
    return labelValue(index < categories.length ? categoryValue(categories[index]) : named?.name ?? coordinates?.[horizontal ? 1 : 0] ?? index + 1);
  });
  result.xAxis = axis(x, theme, horizontal ? undefined : labels);
  result.yAxis = axis(y, theme, horizontal ? labels : undefined);
  const { density, maximum } = densityInfo(option);
  result.series = source.map((item, index) => {
    const type = item.type === 'line' || item.type === 'scatter' ? item.type : 'bar';
    const series = { id: `series-${index}`, name: labelValue(item.name || item.type || `Series ${index + 1}`), type, animation: false };
    if (type === 'scatter') {
      series.data = (item.data || []).flatMap(point => {
        const values = pointValue(point);
        if (!Array.isArray(values) || !Number.isFinite(values[0]) || !Number.isFinite(values[1])) return [];
        const count = Number.isSafeInteger(values[2]) && values[2] >= 0 ? values[2] : null;
        return [{ value: density ? [values[0], values[1], count] : [values[0], values[1]],
          symbol: density && count === null ? 'emptyCircle' : 'circle' }];
      });
      series.symbolSize = density ? values => values[2] === 0 ? 0 : values[2] > 0 && maximum > 1 ? 2 * Math.sqrt(9 + 135 * Math.log(values[2]) / Math.log(maximum)) : 6 : 6;
      series.tooltip = { formatter: ({ value }) => `X ${tooltipText(value[0])}; Y ${tooltipText(value[1])}${density ? `; matched loans ${tooltipText(value[2])}` : ''}` };
      return series;
    }
    series.data = numeric ? (item.data || []).map(point => {
      const values = pointValue(point);
      const a = Array.isArray(values) ? finiteValue(values[0]) : null;
      return [a, a === null ? null : finiteValue(values[1])];
    }) : Array.from({ length }, (_, position) => {
      const point = pointValue(item.data?.[position]);
      return finiteValue(Array.isArray(point) ? point[point.length === 1 ? 0 : horizontal ? 0 : 1] : point);
    });
    if (type === 'line') {
      series.connectNulls = false;
      series.step = ['start', 'middle', 'end'].includes(item.step) ? item.step : false;
      series.showSymbol = true;
      series.symbolSize = 4;
      series.lineStyle = { width: 2 };
    } else {
      series.stack = item.stack === undefined || item.stack === null || item.stack === '' ? undefined : String(item.stack);
      series.stackStrategy = 'samesign';
      series.barMaxWidth = Number.isFinite(item.barMaxWidth) && item.barMaxWidth > 0 ? item.barMaxWidth : 36;
    }
    return series;
  });
  return result;
}

function chartTable(option = {}, title, supplied, coverage, coverageLabel = 'Present / matched') {
  if (supplied) return table(supplied.headers, supplied.rows.map((row) => row.map(exactValue)), `${title} — underlying plotted values`);
  const series = Array.isArray(option.series) ? option.series : option.series ? [option.series] : [];
  const xAxis = first(option.xAxis);
  const yAxis = first(option.yAxis);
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
  const dataset = first(option.dataset);
  if (dataset?.source?.length) {
    const source = dataset.source;
    if (Array.isArray(source[0])) {
      const hasHeader = dataset.sourceHeader === true || (dataset.sourceHeader !== false && source[0].every((v) => typeof v === 'string'));
      const headers = hasHeader ? source[0] : source[0].map((_, i) => `Dimension ${i + 1}`);
      return table(headers, (hasHeader ? source.slice(1) : source).map(row => row.map(exactValue)), `${title} — underlying dataset`);
    }
    const keys = Object.keys(source[0]);
    return table(keys, source.map((row) => keys.map((key) => exactValue(row[key]))), `${title} — underlying dataset`);
  }
  return el('p', 'muted', 'No plotted values are available.');
}

export function createCharts({ loadRuntime = loadLocalRuntime } = {}) {
  let jobs = [];
  let version = 0;
  const frames = new Set();
  const mounted = new Map();
  const preferredScheme = matchMedia('(prefers-color-scheme: dark)');
  let listening = false;
  function release(container, record) {
    record.observer.disconnect();
    record.instance.dispose();
    mounted.delete(container);
  }
  function applyScheme() {
    document.documentElement.classList.toggle('dark', preferredScheme.matches);
    if (!mounted.size) return;
    const theme = themeColors();
    for (const [container, record] of mounted) {
      if (!container.isConnected) release(container, record);
      else record.instance.setOption(chartOption(record.chart, theme), { notMerge: true });
    }
  }
  function activateScheme() {
    if (listening) return;
    applyScheme();
    preferredScheme.addEventListener('change', applyScheme);
    listening = true;
  }
  activateScheme();

  function dispose() {
    version++;
    jobs = [];
    for (const frame of frames) cancelAnimationFrame(frame);
    frames.clear();
    for (const [container, record] of mounted) release(container, record);
    preferredScheme.removeEventListener('change', applyScheme);
    listening = false;
  }
  function chartPanel(chart) {
    activateScheme();
    const p = panel(chart.title, chart.description);
    if (chart.unavailableReason) {
      p.append(notice(chart.unavailableReason, true));
      if (chart.coverage || chart.table) p.append(append(el('details', 'chart-table'), el('summary', '', 'View accessible data table'), chartTable(chart.option, chart.title, chart.table, chart.coverage, chart.coverageLabel)));
      return p;
    }
    const container = el('div', 'chart');
    container.style.height = '220px';
    container.setAttribute('role', 'img');
    container.setAttribute('aria-label', `${chart.title}. Equivalent values are in the table below.`);
    p.append(container);
    if (chart.visual?.kind === 'heatmap') p.append(el('p', 'muted', 'Rose indicates negative values; blue indicates positive values. Zero uses the chart background color; unavailable cells use the muted grid background. Exact values and counts are in the table.'));
    const { density, maximum } = densityInfo(chart.option);
    if (density) p.append(el('p', 'muted', `Density size: circle area increases logarithmically with matched-loan count; radius 3 px at 1 loan${maximum > 1 ? ` and 12 px at ${maximum} loans (chart maximum)` : ''}. Zero counts have zero area; unavailable counts are hollow. Exact counts and ranges are in the table.`));
    p.append(append(el('details', 'chart-table'), el('summary', '', 'View accessible data table'), chartTable(chart.option, chart.title, chart.table, chart.coverage, chart.coverageLabel)));
    jobs.push({ container, chart });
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
      let runtime;
      try {
        runtime = await loadRuntime();
      } catch {
        if (scheduledVersion !== version) return;
        for (const { container } of scheduledJobs) if (container.isConnected) container.append(notice('Chart could not be loaded. Exact values remain available in the table.'));
        return;
      }
      if (scheduledVersion !== version) return;
      const theme = themeColors();
      for (const { container, chart } of scheduledJobs) {
        if (!container.isConnected) continue;
        const instance = runtime.init(container, null, { renderer: 'svg' });
        instance.setOption(chartOption(chart, theme), { notMerge: true });
        const observer = new ResizeObserver(() => {
          const record = mounted.get(container);
          if (!record) return;
          if (!container.isConnected) release(container, record);
          else instance.resize();
        });
        mounted.set(container, { instance, observer, chart });
        observer.observe(container);
      }
    });
    frames.add(frame);
  }
  return { chartPanel, dispose, flush };
}
