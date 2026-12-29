import test from 'node:test';
import assert from 'node:assert/strict';
import { convertChartOption, convertChartVisual, chartElement, formatAxisTick, createCharts } from '../src/ui/charts.mjs';

test('keeps missing financial values distinct from zero and preserves signed stacks', () => {
  const option = {
    xAxis: { type: 'category', data: ['A', 'B', 'C', 'D'] },
    yAxis: { type: 'value' },
    series: [
      { name: 'Flows', type: 'bar', stack: 'cash', data: [25, null, -12, 0] },
      { name: 'Flows', type: 'bar', stack: 'cash', data: [-4, 8] },
      { name: 'Other', type: 'bar', data: [undefined, NaN, Infinity, '9'] },
    ],
  };
  const original = structuredClone(option);
  const model = convertChartOption(option);
  assert.deepEqual(model.data, [
    { category: 'A', value0: 25, value1: -4, value2: null },
    { category: 'B', value0: null, value1: 8, value2: null },
    { category: 'C', value0: -12, value1: null, value2: null },
    { category: 'D', value0: 0, value1: null, value2: null },
  ]);
  assert.deepEqual(model.series.map(({ key, name, stackId }) => ({ key, name, stackId })), [
    { key: 'value0', name: 'Flows', stackId: 'cash' },
    { key: 'value1', name: 'Flows', stackId: 'cash' },
    { key: 'value2', name: 'Other', stackId: undefined },
  ]);
  assert.deepEqual(option, original);
});

test('converts horizontal category axes and coordinate points without swapping amounts', () => {
  const model = convertChartOption({
    xAxis: [{ type: 'value', minInterval: 1 }],
    yAxis: [{ type: 'category', data: [{ value: 'First' }, { value: 'Second' }] }],
    series: { name: 'Amount', stack: 0, data: [{ value: [-7, 'First'] }, [0, 'Second'], [4, 'Third']] },
  });
  assert.equal(model.layout, 'vertical');
  assert.equal(model.valueAxis.minInterval, 1);
  assert.equal(model.series[0].stackId, '0');
  assert.deepEqual(model.data, [
    { category: 'First', value0: -7 },
    { category: 'Second', value0: 0 },
    { category: 'Third', value0: 4 },
  ]);
});

test('retains duplicate category labels and object values rather than aggregating them', () => {
  const model = convertChartOption({
    xAxis: { type: 'category', data: ['Same', 'Same', null] },
    series: [{ name: 'Amount', data: [{ value: 10 }, { value: null }, { value: -2 }, { name: 'Extra', value: 3 }] }],
  });
  assert.deepEqual(model.data, [
    { category: 'Same', value0: 10 },
    { category: 'Same', value0: null },
    { category: null, value0: -2 },
    { category: 'Extra', value0: 3 },
  ]);
});

test('keeps category-only rows unknown and reads vertical coordinate amounts', () => {
  assert.deepEqual(convertChartOption({ xAxis: { type: 'category', data: ['Unreported'] }, series: [{ name: 'Amount', data: [] }] }).data,
    [{ category: 'Unreported', value0: null }]);
  assert.deepEqual(convertChartOption({ series: [{ data: [['April', -8], ['May', null], ['June', 0]] }] }).data, [
    { category: 'April', value0: -8 },
    { category: 'May', value0: null },
    { category: 'June', value0: 0 },
  ]);
});

const runtime = Object.fromEntries(['ResponsiveContainer', 'BarChart', 'Bar', 'LineChart', 'Line', 'ScatterChart', 'Scatter', 'ComposedChart', 'CartesianGrid', 'XAxis', 'YAxis', 'Legend', 'ReferenceLine'].map((name) => [name, name]));
runtime.React = { createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat().filter((child) => child !== false && child != null) }) };
function elements(node, type) {
  if (!node || typeof node !== 'object') return [];
  return [...(node.type === type ? [node] : []), ...node.children.flatMap((child) => elements(child, type))];
}

test('renders lines with gaps in supplied order rather than bars or interpolated missing values', () => {
  const model = convertChartOption({ xAxis: { type: 'category', data: ['June', 'April', 'June'] }, series: [{ type: 'line', name: 'Curve', data: [0.1 + 0.2, null, -3] }] });
  assert.equal(model.kind, 'line');
  assert.deepEqual(model.data.map((row) => row.category), ['June', 'April', 'June']);
  assert.deepEqual(model.data.map((row) => row.value0), [0.1 + 0.2, null, -3]);
  const tree = chartElement(runtime, model);
  assert.equal(elements(tree, 'LineChart').length, 1);
  assert.equal(elements(tree, 'Bar').length, 0);
  assert.equal(elements(tree, 'Line')[0].props.connectNulls, false);
  assert.equal(elements(tree, 'Line')[0].props.type, 'linear');
  assert.equal(elements(tree, 'YAxis')[0].props.tickFormatter(0.1 + 0.2), '0.3');
});

test('renders independent numeric lines without aligning, sorting, or collapsing coordinates', () => {
  const option = { xAxis: { type: 'value', name: 'Amount' }, yAxis: { type: 'value' }, series: [
    { type: 'line', name: 'Same', data: [[1, 2], [3, null], [10, 4], [10, 5], [2, 0], null, [12, 6]] },
    { type: 'line', name: 'Same', data: [{ value: [-4, 7] }, [20, 8]] },
  ] };
  const original = structuredClone(option);
  const model = convertChartOption(option);
  assert.equal(model.kind, 'line');
  assert.deepEqual(model.series[0].data, [
    { x: 1, value0: 2 }, { x: 3, value0: null }, { x: 10, value0: 4 },
    { x: 10, value0: 5 }, { x: 2, value0: 0 }, { x: null, value0: null }, { x: 12, value0: 6 },
  ]);
  assert.deepEqual(model.series[1].data, [{ x: -4, value1: 7 }, { x: 20, value1: 8 }]);
  assert.deepEqual(option, original);
  const tree = chartElement(runtime, model);
  const xAxis = elements(tree, 'XAxis')[0].props;
  assert.equal(xAxis.type, 'number');
  assert.equal(xAxis.dataKey, 'x');
  assert.equal(xAxis.name, 'Amount');
  assert.equal(elements(tree, 'YAxis')[0].props.type, 'number');
  assert.equal(elements(tree, 'LineChart').length, 1);
  assert.equal(elements(tree, 'Bar').length, 0);
  const lines = elements(tree, 'Line');
  assert.deepEqual(lines.map(({ props }) => [props.dataKey, props.name, props.type, props.connectNulls]),
    [['value0', 'Same', 'linear', false], ['value1', 'Same', 'linear', false]]);
  assert.deepEqual(lines.map(({ props }) => props.data), model.series.map((item) => item.data));
});

test('renders ECDF end steps after each numeric coordinate rather than linear ramps', () => {
  const model = convertChartOption({ xAxis: [{ type: 'value' }], yAxis: { type: 'value' }, series: [
    { type: 'line', name: 'ECDF', step: 'end', data: [[1, 0.25], [4, 0.5], [4, 0.75], [20, 1]] },
    { type: 'line', name: 'Linear', data: [[1, 0], [20, 1]] },
  ] });
  const tree = chartElement(runtime, model);
  assert.equal(elements(tree, 'XAxis')[0].props.type, 'number');
  const lines = elements(tree, 'Line');
  assert.deepEqual(lines.map(({ props }) => props.type), ['stepAfter', 'linear']);
  assert.deepEqual(lines[0].props.data, [
    { x: 1, value0: 0.25 }, { x: 4, value0: 0.5 }, { x: 4, value0: 0.75 }, { x: 20, value0: 1 },
  ]);
  assert.equal(lines[0].props.connectNulls, false);
});

test('renders mixed bar and line series while retaining signed bar stacks', () => {
  const tree = chartElement(runtime, convertChartOption({ xAxis: { data: ['A'] }, series: [
    { type: 'bar', stack: 'cash', data: [-5] }, { type: 'bar', stack: 'cash', data: [3] }, { type: 'line', data: [2] },
  ] }));
  assert.equal(elements(tree, 'ComposedChart')[0].props.stackOffset, 'sign');
  assert.deepEqual(elements(tree, 'Bar').map((node) => node.props.stackId), ['cash', 'cash']);
  assert.equal(elements(tree, 'Line').length, 1);
});

test('uses independent numeric scatter coordinates and omits only unplottable pairs', () => {
  const option = { xAxis: { type: 'value', name: 'Ticket' }, yAxis: { type: 'value', name: 'APR' }, series: [
    { type: 'scatter', name: 'Same', data: [[30, 4], [0, -2], [null, 4], [NaN, 1], [4, Infinity], { value: [9, 0] }] },
    { type: 'scatter', name: 'Same', data: [[-3, 0.1 + 0.2], [null, null]] },
  ] };
  const original = structuredClone(option);
  const model = convertChartOption(option);
  assert.equal(model.kind, 'scatter');
  assert.deepEqual(model.series[0].data, [{ x: 30, y: 4 }, { x: 0, y: -2 }, { x: 9, y: 0 }]);
  assert.deepEqual(model.series[1].data, [{ x: -3, y: 0.1 + 0.2 }]);
  assert.deepEqual(option, original);
  const tree = chartElement(runtime, model);
  assert.equal(elements(tree, 'ScatterChart').length, 1);
  assert.equal(elements(tree, 'Bar').length, 0);
  assert.equal(elements(tree, 'Scatter').length, 2);
  for (const type of ['XAxis', 'YAxis']) {
    const axis = elements(tree, type)[0].props;
    assert.equal(axis.type, 'number');
    assert.equal(axis.tickFormatter(0.1 + 0.2), '0.3');
  }
  assert.equal(elements(tree, 'XAxis')[0].props.name, 'Ticket');
  assert.equal(elements(tree, 'YAxis')[0].props.name, 'APR');
});

test('density markers use a shared logarithmic area scale and retain zero and unknown counts', () => {
  const option = { xAxis: { type: 'value' }, yAxis: { type: 'value' }, series: [
    { type: 'scatter', data: [[0, 0, 1], [17, -2, 10], [18, -3, 0], [19, 4, null], [null, 1, 1000]] },
    { type: 'scatter', data: [[30, 7, 100], [31, 8, -1]] },
  ] };
  const original = structuredClone(option);
  const model = convertChartOption(option);
  assert.deepEqual(model.series[0].data, [{ x: 0, y: 0, count: 1 }, { x: 17, y: -2, count: 10 }, { x: 18, y: -3, count: 0 }, { x: 19, y: 4, count: null }]);
  assert.equal(model.maximumCount, 100);
  const scatters = elements(chartElement(runtime, model), 'Scatter');
  const shapes = scatters.flatMap(({ props }) => props.data.map(payload => props.shape({ cx: payload.x, cy: payload.y, payload })));
  assert.deepEqual(shapes.map(shape => [shape.props.cx, shape.props.cy]), [[0, 0], [17, -2], [18, -3], [19, 4], [30, 7], [31, 8]]);
  assert.equal(shapes[0].props.r, 3);
  assert.ok(Math.abs(shapes[1].props.r ** 2 - (9 + 135 / 2)) < 1e-10);
  assert.equal(shapes[2].props.r, 0);
  assert.equal(shapes[3].props.fill, 'none');
  assert.equal(shapes[4].props.r, 12);
  assert.equal(shapes[5].props.fill, 'none');
  assert.deepEqual(option, original);
  for (const count of [1, Number.MAX_SAFE_INTEGER]) {
    const single = convertChartOption({ series: [{ type: 'scatter', data: [[0, 0, count]] }] });
    const scatter = elements(chartElement(runtime, single), 'Scatter')[0];
    const circle = scatter.props.shape({ cx: 0, cy: 0, payload: single.series[0].data[0] });
    assert.equal(circle.props.r, count === 1 ? 3 : 12);
  }
});

test('formats compact numeric axes without rounding small nonzero ticks to zero', () => {
  assert.equal(formatAxisTick(-0), '0');
  assert.equal(formatAxisTick(1 / 3), '0.3333');
  assert.equal(formatAxisTick(-1234567), '-1.235M');
  assert.equal(formatAxisTick(0.00000001), '1.00e-8');
  assert.equal(formatAxisTick(Number.MAX_VALUE), '1.80e+308');
  for (const value of [null, undefined, NaN, Infinity, '2']) assert.equal(formatAxisTick(value), 'Not available');
  const horizontal = chartElement(runtime, convertChartOption({ yAxis: { type: 'category', data: ['A'] }, series: [{ data: [1 / 3] }] }));
  assert.equal(elements(horizontal, 'XAxis')[0].props.tickFormatter(1 / 3), '0.3333');
});

test('draws signed heatmap cells without treating unknown values as zero', () => {
  const input = { kind: 'heatmap', xLabels: ['Second', 'First'], yLabels: ['Row'], unit: '%', cells: [
    { x: 0, y: 0, value: -4, count: 10 }, { x: 1, y: 0, value: null, count: 0 }, { x: 3, y: 0, value: 4, count: 1 },
  ] };
  const model = convertChartVisual(input);
  assert.deepEqual(model.xLabels, ['Second', 'First']);
  assert.equal(model.cells.length, 2);
  assert.equal(model.cells[1].value, null);
  assert.equal(model.cells[1].count, 0);
  const tree = chartElement(runtime, model);
  const cells = elements(tree, 'rect').filter((node) => node.children.length);
  assert.equal(cells.length, 2);
  assert.equal(cells[0].props.fill, 'var(--tone-rose-foreground)');
  assert.equal(cells[1].props.fill, 'var(--muted)');
  assert.ok(cells[0].props.x < cells[1].props.x);
  assert.ok(elements(tree, 'title').some((node) => node.children.join('').includes('Not available; count 0')));
  const zero = chartElement(runtime, convertChartVisual({ ...input, cells: [{ x: 0, y: 0, value: 0, count: null }] }));
  assert.equal(elements(zero, 'rect')[1].props.fillOpacity, 0.18);
});

test('plots box quartiles and whiskers, preserves category slots, and rejects invalid summaries', () => {
  const model = convertChartVisual({ kind: 'box', unit: 'months', groups: [
    { label: 'Valid', min: -4, q1: -2, median: 0, q3: 3, max: 6, count: 11 },
    { label: 'Unknown', min: null, q1: 1, median: 2, q3: 3, max: 4, count: 0 },
    { label: 'Reversed', min: 0, q1: 3, median: 2, q3: 4, max: 5, count: 10 },
  ] });
  assert.deepEqual(model.domain, [-4, 6]);
  assert.deepEqual(model.groups.map((group) => group.min), [-4, null, null]);
  const tree = chartElement(runtime, model);
  assert.equal(elements(tree, 'g').length, 1);
  const box = elements(tree, 'rect')[0].props;
  assert.equal(box.height, 72.5);
  assert.ok(elements(tree, 'title').some((node) => node.children.join('').includes('median 0')));
});

test('keeps empty, constant, and extreme box geometry finite', () => {
  for (const groups of [[], [{ label: 'Constant', min: 0, q1: 0, median: 0, q3: 0, max: 0, count: 5 }],
    [{ label: 'Extreme', min: -Number.MAX_VALUE, q1: -1, median: 0, q3: 1, max: Number.MAX_VALUE, count: 5 }],
    [{ label: 'Tiny', min: 0, q1: 0, median: Number.MIN_VALUE, q3: Number.MIN_VALUE, max: Number.MIN_VALUE, count: 5 }]]) {
    const tree = chartElement(runtime, convertChartVisual({ kind: 'box', groups }));
    for (const tag of ['rect', 'line', 'text']) for (const node of elements(tree, tag)) {
      for (const key of ['x', 'y', 'x1', 'x2', 'y1', 'y2', 'width', 'height']) {
        if (node.props[key] !== undefined) assert.ok(Number.isFinite(node.props[key]), `${tag}.${key}`);
      }
    }
  }
});

test('exposes supplied accessible table values exactly without requiring legacy options', () => {
  class TestNode {
    constructor(tag) { this.tag = tag; this.children = []; this.style = {}; this.attributes = {}; }
    append(...children) { this.children.push(...children); }
    setAttribute(name, value) { this.attributes[name] = value; }
  }
  const originals = { document: globalThis.document, Node: globalThis.Node, matchMedia: globalThis.matchMedia };
  globalThis.Node = TestNode;
  globalThis.document = { createElement: (tag) => new TestNode(tag), documentElement: { classList: { toggle() {} } } };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  try {
    const charts = createCharts();
    const node = charts.chartPanel({ title: 'Exact', visual: { kind: 'box', groups: [] }, table: { headers: ['Value'], rows: [[0.123456789], [null], [0]] } });
    const descendants = (node, tag) => [...(node.tag === tag ? [node] : []), ...node.children.flatMap((child) => descendants(child, tag))];
    assert.deepEqual(descendants(node, 'td').map((cell) => cell.textContent), ['0.123456789', 'Not available', '0']);
    assert.equal(descendants(node, 'caption')[0].textContent, 'Exact — underlying plotted values');
    assert.equal(descendants(node, 'div').find((item) => item.attributes.role === 'img').style.height, '220px');
    const covered = charts.chartPanel({ title: 'Partial ratios', coverageLabel: 'Matched', coverage: [
      { group: 'A', present: 2, total: 6 }, { group: 'B', present: 0, total: 3 }, { group: 'C', present: 1, total: 1 },
    ], option: { xAxis: { type: 'category', data: ['A', 'B', 'C', 'Unknown'] }, series: [{ name: 'Ratio', data: [0.123456789, null, 0, null] }] } });
    assert.deepEqual(descendants(covered, 'th').map(cell => cell.textContent), ['Series', 'Category / point', 'Value (coordinates in order)', 'Matched', 'Total loans', 'Missing / excluded']);
    assert.deepEqual(descendants(covered, 'td').map(cell => cell.textContent), [
      'Ratio', 'A', '0.123456789', '2', '6', '4',
      'Ratio', 'B', 'Not available', '0', '3', '3',
      'Ratio', 'C', '0', '1', '1', '0',
      'Ratio', 'Unknown', 'Not available', 'Not available', 'Not available', 'Not available',
    ]);
    const suppressed = charts.chartPanel({ title: 'Suppressed cohort', unavailableReason: 'Too few outcomes', coverageLabel: 'Known outcomes', coverage: [{ group: 'Small', present: 9, total: 11 }], option: { xAxis: { data: ['Small'] }, series: [{ name: 'NPA (%)', data: [null] }] } });
    assert.deepEqual(descendants(suppressed, 'td').map(cell => cell.textContent), ['NPA (%)', 'Small', 'Not available', '9', '11', '2']);
    assert.equal(descendants(suppressed, 'div').filter(item => item.attributes.role === 'img').length, 0);
    const density = charts.chartPanel({ title: 'Density', option: { series: [{ type: 'scatter', data: [[0, 0, 1], [10, 20, 300]] }] }, table: { headers: ['Minimum', 'Maximum', 'Count'], rows: [[0, 0, 1], [9, 11, 300]] } });
    assert.ok(descendants(density, 'p').some(item => /area increases logarithmically.*12 px at 300 loans/.test(item.textContent)));
    assert.deepEqual(descendants(density, 'td').map(cell => cell.textContent), ['0', '0', '1', '9', '11', '300']);
    charts.dispose();
  } finally {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  }
});
