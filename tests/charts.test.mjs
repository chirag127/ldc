import test from 'node:test';
import assert from 'node:assert/strict';
import { convertChartOption } from '../src/ui/charts.mjs';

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
