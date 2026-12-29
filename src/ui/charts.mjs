import * as echarts from '/vendor/echarts.esm.min.js';
import { el, append, table, panel, notice } from './dom.mjs';

const preferredScheme = matchMedia('(prefers-color-scheme: dark)');
function applyScheme() {
  document.documentElement.classList.toggle('dark', preferredScheme.matches);
}
applyScheme();
preferredScheme.addEventListener('change', applyScheme);

function themedOption(option, container) {
  const style = getComputedStyle(container);
  const token = (name) => style.getPropertyValue(name).trim();
  const colors = ['--primary', '--tone-emerald-foreground', '--tone-violet-foreground', '--tone-amber-foreground', '--tone-rose-foreground'].map(token);
  const fontSize = parseFloat(getComputedStyle(document.documentElement).fontSize) * .875;
  const textStyle = { color: token('--foreground'), fontFamily: style.fontFamily, fontSize };
  const mapComponent = (value, transform) => Array.isArray(value) ? value.map(transform) : value ? transform(value) : value;
  const axis = (value) => ({
    ...value,
    axisLabel: { ...value.axisLabel, color: token('--muted-foreground'), fontSize },
    nameTextStyle: { ...value.nameTextStyle, ...textStyle },
    axisLine: { ...value.axisLine, lineStyle: { ...value.axisLine?.lineStyle, color: token('--border') } },
    splitLine: { ...value.splitLine, lineStyle: { ...value.splitLine?.lineStyle, color: token('--border') } },
  });
  return {
    ...option,
    animation: false,
    color: colors,
    backgroundColor: token('--card'),
    textStyle: { ...option.textStyle, ...textStyle },
    xAxis: mapComponent(option.xAxis, axis),
    yAxis: mapComponent(option.yAxis, axis),
    legend: mapComponent(option.legend, (value) => ({ ...value, textStyle: { ...value.textStyle, ...textStyle } })),
    series: mapComponent(option.series, (value, index = 0) => ({
      ...value,
      ...(value.itemStyle?.color ? { itemStyle: { ...value.itemStyle, color: colors[index % colors.length] } } : {}),
      label: { ...value.label, color: token('--foreground'), fontSize },
    })),
    tooltip: { ...option.tooltip, renderMode: 'richText', backgroundColor: token('--popover'), borderColor: token('--border'), textStyle: { ...option.tooltip?.textStyle, ...textStyle, color: token('--popover-foreground') } },
    aria: { ...option.aria, enabled: true, decal: { show: true } },
  };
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
  let charts = [];
  let version = 0;

  preferredScheme.addEventListener('change', () => {
    for (const { instance, container, option } of charts) instance.setOption(themedOption(option, container));
  });

  function dispose() {
    version++;
    jobs = [];
    for (const { instance, observer } of charts) { observer.disconnect(); instance.dispose(); }
    charts = [];
  }
  function chartPanel(chart) {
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
    jobs.push({ container, option: chart.option });
    return p;
  }
  function flush() {
    const scheduledVersion = version;
    const scheduledJobs = jobs;
    jobs = [];
    requestAnimationFrame(() => {
      if (scheduledVersion !== version) return;
      for (const { container, option } of scheduledJobs) {
        const instance = echarts.init(container, null, { renderer: 'canvas' });
        instance.setOption(themedOption(option, container), { notMerge: true });
        const observer = new ResizeObserver(() => {
          instance.setOption(themedOption(option, container));
          instance.resize();
        });
        observer.observe(container);
        charts.push({ instance, observer, container, option });
      }
    });
  }
  return { chartPanel, dispose, flush };
}
