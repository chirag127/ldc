import test from 'node:test';
import assert from 'node:assert/strict';
import { financialCohorts } from '../src/ui/research.mjs';

const loan = (overrides = {}) => ({ apr: null, tenureMonths: null, amount: null, daysPastDue: null, principalReceived: null, attributes: {}, ...overrides });
const dimension = (result, id) => result.comparisons.find(item => item.id === id);

test('cohort evidence uses known DPD denominators and keeps partial principal coverage explicit', () => {
  const rows = [
    loan({ apr: 10, daysPastDue: 0, principalReceived: 0 }),
    loan({ apr: 12, daysPastDue: 8, principalReceived: 100 }),
    loan({ apr: 14, daysPastDue: null, principalReceived: -20 }),
    loan({ apr: 11, daysPastDue: -1 }),
  ];
  const before = structuredClone(rows);
  const group = dimension(financialCohorts(rows), 'apr').groups[0];
  assert.deepEqual(group, {
    label: '10–<15%', loans: 4, dpdKnown: 2, dpdMissing: 2,
    overdue: 1, overduePercent: 50,
    principalPresent: 3, principalMissing: 1, principalReceived: 80,
  });
  assert.deepEqual(rows, before);
});

test('unobserved DPD and receipts remain unavailable while observed zeros remain zero', () => {
  const result = financialCohorts([
    loan({ apr: 5, daysPastDue: NaN, principalReceived: Infinity }),
    loan({ apr: 10, daysPastDue: 0, principalReceived: 0 }),
  ]);
  const [missing, zero] = dimension(result, 'apr').groups;
  assert.equal(missing.overdue, null);
  assert.equal(missing.overduePercent, null);
  assert.equal(missing.dpdMissing, 1);
  assert.equal(missing.principalReceived, null);
  assert.equal(missing.principalPresent, 0);
  assert.equal(missing.principalMissing, 1);
  assert.equal(zero.overdue, 0);
  assert.equal(zero.overduePercent, 0);
  assert.equal(zero.principalReceived, 0);
  assert.equal(zero.principalPresent, 1);
});

test('numeric bands are lower-inclusive with invalid categories separate, not discarded', () => {
  const rows = [
    loan({ apr: 0, tenureMonths: 0, amount: 0 }),
    loan({ apr: 5, tenureMonths: 3, amount: 1000 }),
    loan({ apr: 50, tenureMonths: 60, amount: 100000 }),
    loan({ apr: -1, tenureMonths: NaN, amount: Infinity }),
    loan({ apr: null, tenureMonths: null, amount: null }),
  ];
  const result = financialCohorts(rows);
  for (const [id, labels] of [
    ['apr', ['0–<5%', '5–<10%', '50+%', 'Missing / invalid']],
    ['tenure', ['0–<3 months', '3–<6 months', '60+ months', 'Missing / invalid']],
    ['ticket', ['0–<1000', '1000–<2500', '100000+', 'Missing / invalid']],
  ]) {
    const groups = dimension(result, id).groups;
    assert.deepEqual(groups.map(group => group.label), labels);
    assert.deepEqual(groups.map(group => group.loans), [1, 1, 1, 2]);
    assert.equal(groups.reduce((count, group) => count + group.loans, 0), rows.length);
  }
});

test('repayment frequency uses only explicit supported values and never infers a schedule', () => {
  const groups = dimension(financialCohorts([
    loan({ attributes: { repaymentFrequency: ' MONTHLY ' } }),
    loan({ attributes: { repaymentFrequency: 'monthly' } }),
    loan({ attributes: { repaymentFrequency: 'weekly' } }),
    loan({ attributes: { repaymentFrequency: 'unsupported' }, tenureMonths: 12 }),
    loan({ tenureMonths: 1, principalReceived: 100 }),
  ]), 'frequency').groups;
  assert.deepEqual(groups.map(group => [group.label, group.loans]), [
    ['weekly', 1], ['monthly', 2], ['Missing / invalid', 2],
  ]);
});

test('mixed currency scopes suppress principal sums and ticket comparisons without hiding field coverage', () => {
  for (const otherCurrency of ['USD', undefined]) {
    const result = financialCohorts([
      loan({ apr: 10, amount: 1000, principalReceived: 10, attributes: { currency: 'INR' } }),
      loan({ apr: 10, amount: 1000, principalReceived: 20, attributes: { currency: otherCurrency } }),
    ]);
    assert.equal(result.comparable, false);
    assert.deepEqual(dimension(result, 'ticket').groups, []);
    const group = dimension(result, 'apr').groups[0];
    assert.equal(group.principalReceived, null);
    assert.equal(group.principalPresent, 2);
    assert.equal(group.principalMissing, 0);
    assert.equal(group.loans, 2);
  }
  const sameCurrency = financialCohorts([
    loan({ apr: 10, principalReceived: 10, attributes: { currency: ' inr ' } }),
    loan({ apr: 10, principalReceived: 20, attributes: { currency: 'INR' } }),
  ]);
  assert.equal(sameCurrency.comparable, true);
  assert.equal(sameCurrency.currency, 'INR');
  assert.equal(dimension(sameCurrency, 'apr').groups[0].principalReceived, 30);
});

test('empty filtered scopes have no invented groups and overflow cannot restart a partial principal sum', () => {
  const empty = financialCohorts([]);
  for (const comparison of empty.comparisons) assert.deepEqual(comparison.groups, []);
  const result = financialCohorts([
    loan({ apr: 10, principalReceived: Number.MAX_VALUE }),
    loan({ apr: 10, principalReceived: Number.MAX_VALUE }),
    loan({ apr: 10, principalReceived: 1 }),
  ]);
  const group = dimension(result, 'apr').groups[0];
  assert.equal(group.principalReceived, null);
  assert.equal(group.principalPresent, 3);
  assert.equal(group.principalMissing, 0);
});
