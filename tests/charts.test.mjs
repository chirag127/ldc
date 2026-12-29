import test from 'node:test';
import assert from 'node:assert/strict';
import { formatAxisTick, createCharts } from '../src/ui/charts.mjs';

class TestNode {
  constructor(tag) { this.tag = tag; this.children = []; this.style = {}; this.attributes = {}; this.isConnected = true; }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this.attributes[name] = value; }
}
const descendants = (node, tag) => [...(node.tag === tag ? [node] : []), ...(node.children || []).flatMap(child => descendants(child, tag))];
const cells = node => descendants(node, 'td').map(cell => cell.textContent);

async function withCharts(run, loadRuntime) {
  const names = ['document', 'Node', 'matchMedia', 'getComputedStyle', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame'];
  const originals = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const frames = new Map();
  const observers = [];
  const instances = [];
  const listeners = new Set();
  let nextFrame = 0;
  let dark = false;
  const scheme = { matches: false, addEventListener: (_, listener) => listeners.add(listener), removeEventListener: (_, listener) => listeners.delete(listener) };
  const lightColors = { '--primary': '#174f78', '--tone-emerald-foreground': '#285b46', '--tone-violet-foreground': '#6b4e9b', '--tone-amber-foreground': '#895c13', '--tone-rose-foreground': '#963c50', '--foreground': '#17212b', '--muted-foreground': '#586572', '--border': '#d5d2cb', '--background': '#ffffff', '--muted': '#efede7' };
  const runtime = { init(container, theme, options) {
    const instance = { container, theme, options, updates: [], resizes: 0, disposals: 0,
      setOption(option, settings) { this.updates.push({ option, settings }); },
      resize() { this.resizes++; }, dispose() { this.disposals++; } };
    instances.push(instance);
    return instance;
  } };
  Object.assign(globalThis, {
    Node: TestNode,
    document: { createElement: tag => new TestNode(tag), documentElement: { classList: { toggle(_, value) { dark = value; } } } },
    matchMedia: () => scheme,
    getComputedStyle: () => ({ fontFamily: 'system-ui', getPropertyValue: name => dark ? name === '--primary' ? '#7dd3fc' : name === '--background' ? '#102030' : lightColors[name] : lightColors[name] }),
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); }
      observe(container) { this.container = container; }
      disconnect() { this.disconnected = true; }
    },
    requestAnimationFrame: callback => { frames.set(++nextFrame, callback); return nextFrame; },
    cancelAnimationFrame: id => frames.delete(id),
  });
  const charts = createCharts({ loadRuntime: loadRuntime || (() => Promise.resolve(runtime)) });
  const context = { charts, runtime, instances, observers, frames, listeners, scheme,
    async render(chart) {
      const node = charts.chartPanel(chart);
      charts.flush();
      await this.drain();
      return { node, option: instances.at(-1)?.updates.at(-1)?.option };
    },
    async drain() { const pending = [...frames.values()]; frames.clear(); await Promise.all(pending.map(callback => callback())); },
    changeTheme() { scheme.matches = true; for (const listener of listeners) listener(); },
  };
  try { await run(context); } finally {
    charts.dispose();
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  }
}

test('passes signed stacks and distinct missing values to native SVG charts without mutating input', async () => {
  await withCharts(async ctx => {
    const input = { title: 'Flows', option: {
      xAxis: { type: 'category', data: ['A', 'B', 'C', 'D'] }, yAxis: { type: 'value' },
      series: [
        { name: 'Flows', type: 'bar', stack: 'cash', data: [25, null, -12, 0] },
        { name: 'Flows', type: 'bar', stack: 'cash', data: [-4, 8] },
        { name: 'Other', type: 'bar', data: [undefined, NaN, Infinity, '9'] },
      ],
    } };
    const original = structuredClone(input);
    const { option } = await ctx.render(input);
    assert.deepEqual(option.series.map(item => item.data), [[25, null, -12, 0], [-4, 8, null, null], [null, null, null, null]]);
    assert.deepEqual(option.series.map(item => item.stack), ['cash', 'cash', undefined]);
    assert.ok(option.series.every(item => item.stackStrategy === 'samesign'));
    assert.equal(new Set(option.series.map(item => item.id)).size, 3);
    assert.deepEqual(option.series.map(item => item.name), ['Flows', 'Flows', 'Other']);
    assert.deepEqual(ctx.instances[0].options, { renderer: 'svg' });
    assert.deepEqual(ctx.instances[0].updates[0].settings, { notMerge: true });
    assert.deepEqual(input, original);
    assert.equal(option.animation, false);
    assert.equal(option.color[0], '#174f78');
  });
});

test('keeps horizontal amounts, duplicate category positions, and category-only unknown rows', async () => {
  await withCharts(async ctx => {
    const { option } = await ctx.render({ title: 'Horizontal', option: {
      xAxis: [{ type: 'value', minInterval: 1 }], yAxis: [{ type: 'category', data: [{ value: 'Same' }, { value: 'Same' }] }],
      series: { name: 'Amount', stack: 0, data: [{ value: [-7, 'First'] }, [0, 'Second'], [4, 'Third']] },
    } });
    assert.equal(option.xAxis.type, 'value');
    assert.equal(option.xAxis.minInterval, 1);
    assert.equal(option.series[0].stack, '0');
    assert.deepEqual(option.yAxis.data, ['Same', 'Same', 'Third']);
    assert.deepEqual(option.series[0].data, [-7, 0, 4]);
    const vertical = await ctx.render({ title: 'Vertical', option: { xAxis: { data: ['Same', 'Same', null, 'Unreported'] }, series: [{ data: [{ value: 10 }, { value: null }, { value: -2 }] }] } });
    assert.deepEqual(vertical.option.xAxis.data, ['Same', 'Same', 'Not available', 'Unreported']);
    assert.deepEqual(vertical.option.series[0].data, [10, null, -2, null]);
    const coordinates = await ctx.render({ title: 'Coordinates', option: { series: [{ data: [['April', -8], ['May', null], ['June', 0]] }] } });
    assert.deepEqual(coordinates.option.xAxis.data, ['April', 'May', 'June']);
    assert.deepEqual(coordinates.option.series[0].data, [-8, null, 0]);
  });
});

test('preserves numeric ECDF steps, Lorenz coordinates, gaps and independent series order', async () => {
  await withCharts(async ctx => {
    const input = { title: 'Numeric lines', option: { xAxis: [{ type: 'value', name: 'Amount' }], yAxis: { type: 'value' }, series: [
      { name: 'Same', type: 'line', step: 'end', data: [[1, 0.25], [4, 0.5], [4, 0.75], [20, 1], [2, null], null] },
      { name: 'Same', type: 'line', data: [{ value: [0, 0] }, [10, 0.2], [100, 100]] },
    ] } };
    const original = structuredClone(input);
    const { option } = await ctx.render(input);
    assert.equal(option.xAxis.type, 'value');
    assert.equal(option.yAxis.type, 'value');
    assert.equal(option.xAxis.name, 'Amount');
    assert.deepEqual(option.series.map(item => item.step), ['end', false]);
    assert.deepEqual(option.series[0].data, [[1, 0.25], [4, 0.5], [4, 0.75], [20, 1], [2, null], [null, null]]);
    assert.deepEqual(option.series[1].data, [[0, 0], [10, 0.2], [100, 100]]);
    assert.ok(option.series.every(item => item.connectNulls === false));
    assert.deepEqual(input, original);
  });
});

test('preserves mixed category lines and signed bars without connecting missing observations', async () => {
  await withCharts(async ctx => {
    const { option } = await ctx.render({ title: 'Mixed', option: { xAxis: { data: ['June', 'April', 'June'] }, series: [
      { type: 'bar', stack: 'cash', data: [-5, null, 0] }, { type: 'bar', stack: 'cash', data: [3] }, { type: 'line', data: [0.1 + 0.2, null, -3] },
    ] } });
    assert.deepEqual(option.xAxis.data, ['June', 'April', 'June']);
    assert.deepEqual(option.series.map(item => item.type), ['bar', 'bar', 'line']);
    assert.deepEqual(option.series[2].data, [0.1 + 0.2, null, -3]);
    assert.equal(option.series[2].connectNulls, false);
    assert.equal(option.series[2].step, false);
  });
});

test('density scatter uses shared logarithmic area, hollow unknowns and zero area for zero counts', async () => {
  await withCharts(async ctx => {
    const input = { title: 'Density', option: { xAxis: { type: 'value', name: 'Ticket' }, yAxis: { type: 'value', name: 'APR' }, series: [
      { type: 'scatter', data: [[0, 0, 1], [17, -2, 10], [18, -3, 0], [19, 4, null], [null, 1, 1000], [NaN, 1], [1, Infinity]] },
      { type: 'scatter', data: [[30, 7, 100], [31, 8, -1]] },
    ] } };
    const original = structuredClone(input);
    const { option, node } = await ctx.render(input);
    assert.equal(option.xAxis.name, 'Ticket');
    assert.equal(option.yAxis.name, 'APR');
    const points = option.series.flatMap(series => series.data.map(point => ({ ...point, size: series.symbolSize(point.value) })));
    assert.deepEqual(points.map(point => point.value), [[0, 0, 1], [17, -2, 10], [18, -3, 0], [19, 4, null], [30, 7, 100], [31, 8, null]]);
    assert.equal(points[0].size, 6);
    assert.ok(Math.abs((points[1].size / 2) ** 2 - (9 + 135 / 2)) < 1e-10);
    assert.equal(points[2].size, 0);
    assert.equal(points[3].symbol, 'emptyCircle');
    assert.equal(points[4].size, 24);
    assert.equal(points[5].symbol, 'emptyCircle');
    assert.ok(descendants(node, 'p').some(item => /area increases logarithmically.*12 px at 100 loans/.test(item.textContent)));
    assert.deepEqual(input, original);
    for (const count of [1, Number.MAX_SAFE_INTEGER]) {
      const single = await ctx.render({ title: 'Single', option: { series: [{ type: 'scatter', data: [[0, 0, count]] }] } });
      assert.equal(single.option.series[0].symbolSize([0, 0, count]), count === 1 ? 6 : 24);
    }
  });
});

test('native heatmaps preserve signs, null cells, counts and category coordinates', async () => {
  await withCharts(async ctx => {
    const { option } = await ctx.render({ title: 'Heatmap', visual: { kind: 'heatmap', xLabels: ['Second', 'First'], yLabels: ['Row'], unit: '%', cells: [
      { x: 0, y: 0, value: -4, count: 10 }, { x: 1, y: 0, value: null, count: 0 }, { x: 3, y: 0, value: 4, count: 1 },
    ] } });
    assert.equal(option.series[0].type, 'heatmap');
    assert.deepEqual(option.xAxis.data, ['Second', 'First']);
    assert.deepEqual(option.series[0].data, [[0, 0, -4, 10], [1, 0, null, 0]]);
    assert.equal(option.visualMap.min, -4);
    assert.equal(option.visualMap.max, 4);
    assert.equal(option.visualMap.dimension, 2);
    assert.equal(option.visualMap.inRange.color[0], '#963c50');
    assert.notEqual(option.visualMap.inRange.color[1], option.grid.backgroundColor);
    assert.match(option.tooltip.formatter({ value: [1, 0, null, 0] }), /Not available %; count 0/);
    const zero = await ctx.render({ title: 'Zero', visual: { kind: 'heatmap', xLabels: ['A'], yLabels: ['B'], cells: [{ x: 0, y: 0, value: 0, count: null }] } });
    assert.deepEqual(zero.option.series[0].data, [[0, 0, 0, null]]);
    assert.ok(zero.option.visualMap.min < zero.option.visualMap.max);
  });
});

test('native boxplots preserve quartiles, invalid slots, and extreme finite values', async () => {
  await withCharts(async ctx => {
    const { option } = await ctx.render({ title: 'Boxes', visual: { kind: 'box', unit: 'months', groups: [
      { label: 'Valid', min: -4, q1: -2, median: 0, q3: 3, max: 6, count: 11 },
      { label: 'Unknown', min: null, q1: 1, median: 2, q3: 3, max: 4, count: 0 },
      { label: 'Reversed', min: 0, q1: 3, median: 2, q3: 4, max: 5, count: 10 },
    ] } });
    assert.equal(option.series[0].type, 'boxplot');
    assert.deepEqual(option.xAxis.data, ['Valid', 'Unknown', 'Reversed']);
    assert.deepEqual(option.series[0].data, [[-4, -2, 0, 3, 6], [null, null, null, null, null], [null, null, null, null, null]]);
    assert.match(option.tooltip.formatter({ dataIndex: 0 }), /Median 0/);
    for (const values of [[0, 0, 0, 0, 0], [-Number.MAX_VALUE, -1, 0, 1, Number.MAX_VALUE], [0, 0, Number.MIN_VALUE, Number.MIN_VALUE, Number.MIN_VALUE]]) {
      const [min, q1, median, q3, max] = values;
      const extreme = await ctx.render({ title: 'Extreme', visual: { kind: 'box', groups: [{ label: 'Finite', min, q1, median, q3, max }] } });
      assert.deepEqual(extreme.option.series[0].data, [values]);
    }
    const empty = await ctx.render({ title: 'Empty', visual: { kind: 'box', groups: [] } });
    assert.deepEqual(empty.option.series[0].data, []);
  });
});

test('formats compact axes without rounding small nonzero ticks to zero', () => {
  assert.equal(formatAxisTick(-0), '0');
  assert.equal(formatAxisTick(1 / 3), '0.3333');
  assert.equal(formatAxisTick(-1234567), '-1.235M');
  assert.equal(formatAxisTick(0.00000001), '1.00e-8');
  assert.equal(formatAxisTick(Number.MAX_VALUE), '1.80e+308');
  for (const value of [null, undefined, NaN, Infinity, '2']) assert.equal(formatAxisTick(value), 'Not available');
});

test('shows exact accessible tables and suppressed coverage independently of rendering', async () => {
  await withCharts(async ctx => {
    const exact = ctx.charts.chartPanel({ title: 'Exact', visual: { kind: 'box', groups: [] }, table: { headers: ['Value'], rows: [[0.123456789], [null], [0]] } });
    assert.deepEqual(cells(exact), ['0.123456789', 'Not available', '0']);
    assert.equal(descendants(exact, 'caption')[0].textContent, 'Exact — underlying plotted values');
    const chart = descendants(exact, 'div').find(item => item.attributes.role === 'img');
    assert.equal(chart.style.height, '220px');
    assert.match(chart.attributes['aria-label'], /Equivalent values are in the table below/);
    assert.equal(descendants(exact, 'div').find(item => item.attributes.role === 'region').tabIndex, 0);
    const covered = ctx.charts.chartPanel({ title: 'Partial ratios', coverageLabel: 'Matched', coverage: [
      { group: 'A', present: 2, total: 6 }, { group: 'B', present: 0, total: 3 }, { group: 'C', present: 1, total: 1 },
    ], option: { xAxis: { type: 'category', data: ['A', 'B', 'C', 'Unknown'] }, series: [{ name: 'Ratio', data: [0.123456789, null, 0, null] }] } });
    assert.deepEqual(descendants(covered, 'th').map(cell => cell.textContent), ['Series', 'Category / point', 'Value (coordinates in order)', 'Matched', 'Total loans', 'Missing / excluded']);
    assert.deepEqual(cells(covered), ['Ratio', 'A', '0.123456789', '2', '6', '4', 'Ratio', 'B', 'Not available', '0', '3', '3', 'Ratio', 'C', '0', '1', '1', '0', 'Ratio', 'Unknown', 'Not available', 'Not available', 'Not available', 'Not available']);
    const suppressed = ctx.charts.chartPanel({ title: 'Suppressed cohort', unavailableReason: 'Too few outcomes', coverageLabel: 'Known outcomes', coverage: [{ group: 'Small', present: 9, total: 11 }], option: { xAxis: { data: ['Small'] }, series: [{ name: 'NPA (%)', data: [null] }] } });
    assert.deepEqual(cells(suppressed), ['NPA (%)', 'Small', 'Not available', '9', '11', '2']);
    assert.equal(descendants(suppressed, 'div').filter(item => item.attributes.role === 'img').length, 0);
    const unavailableTable = ctx.charts.chartPanel({ title: 'Unavailable', unavailableReason: 'No matched values', table: { headers: ['Count'], rows: [[0]] } });
    assert.deepEqual(cells(unavailableTable), ['0']);
  });
});

test('allows only supported data options and uses rich-text tooltips, never imported HTML or callbacks', async () => {
  await withCharts(async ctx => {
    const poison = () => { throw new Error('Untrusted callback executed'); };
    const label = '<img src=x onerror=alert(1)>{evil|text}';
    const { option, node } = await ctx.render({ title: label, option: {
      animation: true, graphic: { type: 'image', style: { image: 'https://example.invalid/leak' } },
      tooltip: { renderMode: 'html', formatter: poison }, xAxis: { data: [label], axisLabel: { formatter: poison } },
      series: [{ name: label, type: 'bar', data: [{ value: 1, itemStyle: { color: poison }, tooltip: { formatter: poison } }], itemStyle: { color: poison }, animation: true }],
    } });
    assert.equal(option.tooltip.renderMode, 'richText');
    assert.equal(option.graphic, undefined);
    assert.equal(option.animation, false);
    assert.equal(option.series[0].animation, false);
    assert.deepEqual(option.series[0].data, [1]);
    assert.equal(option.series[0].itemStyle, undefined);
    assert.equal(option.xAxis.axisLabel.formatter(label), label);
    const text = option.tooltip.formatter({ name: label, seriesName: label, value: 1 });
    assert.ok(text.includes('｛evil|text｝'));
    assert.ok(!text.includes('{evil|text}'));
    assert.ok(cells(node).includes(label));
  });
});

test('resizes on container changes, refreshes resolved theme colors, and releases detached charts', async () => {
  await withCharts(async ctx => {
    await ctx.render({ title: 'Lifecycle', option: { series: [{ data: [1] }] } });
    const instance = ctx.instances[0];
    const observer = ctx.observers[0];
    assert.equal(observer.container, instance.container);
    observer.callback();
    assert.equal(instance.resizes, 1);
    ctx.changeTheme();
    assert.equal(instance.updates.length, 2);
    assert.equal(instance.updates[1].option.color[0], '#7dd3fc');
    assert.equal(instance.updates[1].option.tooltip.backgroundColor, '#102030');
    instance.container.isConnected = false;
    observer.callback();
    assert.equal(instance.disposals, 1);
    assert.equal(observer.disconnected, true);
    ctx.charts.dispose();
    assert.equal(instance.disposals, 1);
    assert.equal(ctx.listeners.size, 0);
    observer.callback();
    assert.equal(instance.resizes, 1);
  });
});

test('dispose cancels queued frames and async imports cannot resurrect old charts', async () => {
  let resolveRuntime;
  const pending = new Promise(resolve => { resolveRuntime = resolve; });
  await withCharts(async ctx => {
    ctx.charts.chartPanel({ title: 'Cancelled frame', option: { series: [{ data: [1] }] } });
    ctx.charts.flush();
    ctx.charts.dispose();
    assert.equal(ctx.frames.size, 0);
    ctx.charts.chartPanel({ title: 'Old generation', option: { series: [{ data: [2] }] } });
    ctx.charts.flush();
    const draining = ctx.drain();
    ctx.charts.dispose();
    resolveRuntime(ctx.runtime);
    await draining;
    assert.equal(ctx.instances.length, 0);
    await ctx.render({ title: 'New generation', option: { series: [{ data: [3] }] } });
    assert.equal(ctx.instances.length, 1);
    assert.deepEqual(ctx.instances[0].updates[0].option.series[0].data, [3]);
    ctx.charts.dispose();
    assert.equal(ctx.instances[0].disposals, 1);
    assert.equal(ctx.observers[0].disconnected, true);
  }, () => pending);
});

test('skips disconnected pending containers and retains exact tables when import fails', async () => {
  await withCharts(async ctx => {
    const panel = ctx.charts.chartPanel({ title: 'Detached', option: { series: [{ data: [1] }] } });
    descendants(panel, 'div').find(item => item.attributes.role === 'img').isConnected = false;
    ctx.charts.flush();
    await ctx.drain();
    assert.equal(ctx.instances.length, 0);
  });
  await withCharts(async ctx => {
    const { node } = await ctx.render({ title: 'Failed import', table: { headers: ['Exact'], rows: [[0.123456789], [null], [0]] } });
    assert.deepEqual(cells(node), ['0.123456789', 'Not available', '0']);
    assert.ok(descendants(node, 'div').some(item => /Chart could not be loaded/.test(item.textContent || '')));
    assert.equal(ctx.instances.length, 0);
  }, () => Promise.reject(new Error('Module unavailable')));
});
