import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortfolioLoader, createPortfolioViews, parsePortfolioManifest, readSavedResponse, selectPortfolioCharts, selectOverviewNpa } from '../src/ui/portfolio.mjs';
import { parseImport, canonicalSnapshotContent } from '../src/imports.mjs';
import { analyze } from '../src/analysis.mjs';
import { createPrivateLedgerSession } from '../src/ui/private-ledger.mjs';

const json = (value) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
function fixture(month = '10') {
  const capturedAt = `2026-${month}-20T12:00:00.000Z`;
  const input = { schema: 'ldc-analysis/v1', capturedAt, loans: [
    { id: 'synthetic-loan', status: 'OPEN', outstanding: 40, outcome: { npa: true, observedAt: capturedAt.slice(0, 10), source: 'Synthetic observation' } },
  ] };
  const snapshot = parseImport(JSON.stringify(input));
  const identity = { schema: 'ldc-private-ledger-links/v1', capturedAt, snapshotContent: canonicalSnapshotContent(snapshot), identityKind: 'exact-source-loan-id', links: [
    { normalizedId: 'synthetic-loan', sourceLoanId: 'synthetic-loan', sourceBorrowerName: 'Synthetic borrower', sourceRow: 1, sourceList: 'Open', sourceStatus: 'NPA', sourceOutstanding: 40 },
  ] };
  return { input, snapshot, identity };
}
const metadata = (data) => ({ capturedAt: data.snapshot.capturedAt, rowCount: data.snapshot.rows.length });
const manifestFor = (current, history = null) => ({ ok: true, current: metadata(current), history: history ? metadata(history) : null, limitations: ['Captures are not joined.'] });
function transport(current, history = null, manifest = manifestFor(current, history)) {
  return async (path) => {
    if (path === '/api/portfolio') return json(manifest);
    const data = path.startsWith('/api/portfolio/current/') ? current : history;
    assert.ok(data, 'No request for absent history');
    return json(path.endsWith('/identity') ? data.identity : data.input);
  };
}

// Synthetic fixtures only; never read saved account artifacts.
test('manifest requires bounded capture metadata, ordered history and limitations', () => {
  const current = fixture('11'); const history = fixture();
  const value = manifestFor(current, history);
  assert.deepEqual(parsePortfolioManifest(JSON.stringify(value)), value);
  assert.deepEqual(parsePortfolioManifest(JSON.stringify(manifestFor(current))), manifestFor(current));
  for (const invalid of [
    null, [], { ...value, ok: false }, { ...value, history: undefined },
    { ...value, current: { ...value.current, rowCount: -1 } },
    { ...value, current: { ...value.current, rowCount: 10_001 } },
    { ...value, current: { ...value.current, rowCount: 1.5 } },
    { ...value, current: { ...value.current, capturedAt: '2026-02-30T12:00:00Z' } },
    { ...value, history: value.current }, { ...value, limitations: [''] },
    { ...value, limitations: ['a'.repeat(2001)] },
  ]) assert.throws(() => parsePortfolioManifest(JSON.stringify(invalid)), /invalid/);
});

test('manifest accepts an optional canonical generation and rejects malformed generations', () => {
  const manifest = manifestFor(fixture());
  const generation = '00000000-0000-4000-8000-000000000001';
  assert.deepEqual(parsePortfolioManifest(JSON.stringify({ ...manifest, generation })), { ...manifest, generation });
  for (const invalid of [null, 1, '', 'a'.repeat(9000), generation.toUpperCase().replace(/1$/, 'A'), `${generation},${generation}`]) {
    assert.throws(() => parsePortfolioManifest(JSON.stringify({ ...manifest, generation: invalid })), /invalid/);
  }
});

test('interleaved independent loads pin all payloads despite another manifest publication', async () => {
  const oldGeneration = '00000000-0000-4000-8000-000000000001';
  const newGeneration = '00000000-0000-4000-8000-000000000002';
  const versions = new Map([
    [oldGeneration, { current: fixture('11'), history: fixture('10') }],
    [newGeneration, { current: fixture('12'), history: fixture('11') }],
  ]);
  let active = oldGeneration;
  let release;
  let started;
  const pending = new Promise(resolve => { release = resolve; });
  const snapshotStarted = new Promise(resolve => { started = resolve; });
  const payloads = [];
  const commits = [];
  const fetcher = async (path, options) => {
    const generation = new Headers(options.headers).get('X-LDC-Generation');
    if (path === '/api/portfolio') {
      assert.equal(generation, null);
      const version = versions.get(active);
      return json({ ...manifestFor(version.current, version.history), generation: active });
    }
    payloads.push({ path, generation });
    const version = versions.get(generation);
    assert.ok(version, 'Every payload must name its manifest generation');
    if (generation === oldGeneration && path === '/api/portfolio/current/snapshot') {
      started();
      await pending;
    }
    const data = path.includes('/current/') ? version.current : version.history;
    return json(path.endsWith('/identity') ? data.identity : data.input);
  };
  const loader = () => createPortfolioLoader({ enabled: true, fetcher, commit(snapshot, identity, history, manifest) {
    const version = versions.get(manifest.generation);
    assert.equal(snapshot.capturedAt, version.current.snapshot.capturedAt);
    assert.equal(identity, JSON.stringify(version.current.identity));
    assert.equal(history.snapshot.capturedAt, version.history.snapshot.capturedAt);
    assert.equal(history.identityText, JSON.stringify(version.history.identity));
    commits.push(manifest.generation);
  } });
  const earlier = loader().load();
  await snapshotStarted;
  active = newGeneration;
  assert.equal(await loader().load(), true);
  assert.deepEqual(commits, [newGeneration]);
  release();
  assert.equal(await earlier, true);
  assert.deepEqual(commits, [newGeneration, oldGeneration]);
  for (const generation of versions.keys()) {
    assert.deepEqual(payloads.filter(item => item.generation === generation).map(item => item.path), [
      '/api/portfolio/current/snapshot', '/api/portfolio/current/identity', '/api/portfolio/history/snapshot', '/api/portfolio/history/identity',
    ]);
  }
});

test('stream limit counts UTF-8 bytes despite dishonest content length and rejects invalid encoding', async () => {
  const encoded = new TextEncoder().encode('"é"');
  const response = () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(encoded.slice(0, 2)); controller.enqueue(encoded.slice(2)); controller.close();
  } }), { headers: { 'Content-Type': 'application/json', 'Content-Length': '1' } });
  assert.equal(await readSavedResponse(response(), 4), '"é"');
  await assert.rejects(readSavedResponse(response(), 3), /size limit/);
  await assert.rejects(readSavedResponse(new Response('<html>', { headers: { 'Content-Type': 'text/html' } }), 100), /did not return JSON/);
  await assert.rejects(readSavedResponse(new Response('', { status: 401 }), 100), /pair the local browser/);
  await assert.rejects(readSavedResponse(new Response(new Uint8Array([0xc3]), { headers: { 'Content-Type': 'application/json' } }), 100));
});

test('static mode makes no requests', async () => {
  let calls = 0;
  const loader = createPortfolioLoader({ enabled: false, fetcher() { calls++; throw new Error('Unexpected request'); }, commit() { throw new Error('Unexpected commit'); } });
  assert.equal(await loader.load(), false);
  assert.equal(calls, 0);
});

test('one atomic commit binds current and history separately without merging identities', async () => {
  const current = fixture('11'); const history = fixture();
  let accepted = history.snapshot;
  const ledger = createPrivateLedgerSession(() => accepted);
  const requests = [];
  let commits = 0;
  const loader = createPortfolioLoader({ enabled: true, async fetcher(path, options) {
    requests.push(path);
    assert.equal(options.cache, 'no-store'); assert.equal(options.credentials, 'same-origin'); assert.equal(options.redirect, 'error');
    assert.equal(new Headers(options.headers).get('X-LDC-Generation'), null);
    return transport(current, history)(path);
  }, commit(snapshot, text, historical, manifest) {
    commits++;
    accepted = snapshot;
    ledger.replace(text);
    assert.equal(snapshot.capturedAt, current.snapshot.capturedAt);
    assert.equal(snapshot.rows.length, 1);
    assert.equal(historical.snapshot.capturedAt, history.snapshot.capturedAt);
    assert.equal(historical.identityText, JSON.stringify(history.identity));
    assert.deepEqual(manifest, manifestFor(current, history));
  } });
  assert.equal(await loader.load(), true);
  assert.equal(commits, 1);
  assert.equal(ledger.entries().get('synthetic-loan').sourceBorrowerName, 'Synthetic borrower');
  assert.equal(JSON.stringify(accepted).includes('Synthetic borrower'), false);
  assert.deepEqual(requests, ['/api/portfolio', '/api/portfolio/current/snapshot', '/api/portfolio/current/identity', '/api/portfolio/history/snapshot', '/api/portfolio/history/identity']);
});

test('missing history is explicit and requests only the current pair', async () => {
  const current = fixture('11'); let commits = 0;
  const loader = createPortfolioLoader({ enabled: true, fetcher: transport(current), commit(snapshot, text, history, manifest) {
    commits++; assert.equal(history, null); assert.equal(manifest.history, null);
  } });
  assert.equal(await loader.load(), true); assert.equal(commits, 1);
});

test('a missing or mismatched required pair leaves the entire workspace unchanged', async () => {
  const current = fixture('11'); const history = fixture();
  const good = transport(current, history);
  for (const [target, response] of [
    ['/api/portfolio/current/identity', () => new Response('', { status: 404 })],
    ['/api/portfolio/history/identity', () => json(current.identity)],
    ['/api/portfolio/history/identity', () => json({ ...history.identity, snapshotContent: current.identity.snapshotContent })],
    ['/api/portfolio/history/snapshot', () => json(current.input)],
    ['/api/portfolio/history/snapshot', () => json({ ...history.input, loans: [{ ...history.input.loans[0], outstanding: 41 }] })],
    ['/api/portfolio', () => json({ ...manifestFor(current, history), current: { ...metadata(current), rowCount: 2 } })],
  ]) {
    let commits = 0;
    const loader = createPortfolioLoader({ enabled: true, fetcher: (path) => path === target ? response() : good(path), commit() { commits++; } });
    await assert.rejects(loader.load());
    assert.equal(commits, 0);
  }
});

test('a newer load wins even when an older manifest transport ignores abort', async () => {
  const current = fixture('11'); const history = fixture();
  let release; let first = true; let commits = 0;
  const pending = new Promise((resolve) => { release = resolve; });
  const loader = createPortfolioLoader({ enabled: true, fetcher(path) {
    if (first) { first = false; return pending; }
    return transport(current, history)(path);
  }, commit() { commits++; } });
  const older = loader.load();
  assert.equal(await loader.load(), true);
  release(json(manifestFor(current, history)));
  assert.equal(await older, false); assert.equal(commits, 1);
});

test('a newer load invalidates an in-flight historical pair without partial commit', async () => {
  const current = fixture('11'); const history = fixture();
  let release; let started; let delay = true; let commits = 0;
  const pending = new Promise((resolve) => { release = resolve; });
  const identityStarted = new Promise((resolve) => { started = resolve; });
  const loader = createPortfolioLoader({ enabled: true, fetcher(path) {
    if (delay && path === '/api/portfolio/history/identity') { delay = false; started(); return pending; }
    return transport(current, history)(path);
  }, commit() { commits++; } });
  const older = loader.load(); await identityStarted;
  assert.equal(await loader.load(), true);
  release(json(history.identity));
  assert.equal(await older, false); assert.equal(commits, 1);
});

test('cancel during the historical identity read prevents a partial or late commit', async () => {
  const current = fixture('11'); const history = fixture();
  let release; let started; let commits = 0;
  const pending = new Promise((resolve) => { release = resolve; });
  const identityStarted = new Promise((resolve) => { started = resolve; });
  const loader = createPortfolioLoader({ enabled: true, fetcher(path) {
    if (path === '/api/portfolio/history/identity') { started(); return pending; }
    return transport(current, history)(path);
  }, commit() { commits++; } });
  const loading = loader.load(); await identityStarted;
  assert.equal(commits, 0);
  loader.cancel(); release(json(history.identity));
  assert.equal(await loading, false); assert.equal(commits, 0);
});

test('cancelled manifest never starts snapshot requests', async () => {
  const current = fixture('11'); let release; let calls = 0;
  const pending = new Promise((resolve) => { release = resolve; });
  const loader = createPortfolioLoader({ enabled: true, fetcher() { calls++; return pending; }, commit() { throw new Error('Unexpected commit'); } });
  const loading = loader.load(); loader.cancel(); release(json(manifestFor(current)));
  assert.equal(await loading, false); assert.equal(calls, 1);
});

test('Overview NPA uses one explicit source and never fills historical gaps from current outcomes', () => {
  const result = (npa) => analyze(Array.from({ length: 10 }, (_, i) => ({ ...fixture().snapshot.rows[0], id: `test-${i}`, tenureMonths: 12, outcome: { npa, observedAt: '2026-10-20', source: 'Observed ledger' } })), { asOf: '2026-11-30' });
  const current = result(false), history = result(true);
  const selected = selectOverviewNpa(current, history);
  assert.equal(selected.historical, true);
  assert.ok(selected.charts.some(chart => chart.id === 'reference-npa-tenure'));
  assert.ok(selected.charts.every(chart => history.charts.includes(chart)));
  assert.equal(new Set(selected.charts.map(chart => chart.id)).size, selected.charts.length);
  assert.ok(selectOverviewNpa(current).charts.every(chart => current.charts.includes(chart)));
  assert.ok(selectOverviewNpa(current).charts.length > 0);
  assert.deepEqual(selectOverviewNpa(current, { charts: [] }).charts, []);
  assert.deepEqual(selectOverviewNpa({ charts: [] }).charts, []);
});

const portfolioTabs = ['exposure', 'repayment', 'earnings', 'risk', 'tenure', 'history', 'coverage'];
const chartFixture = (id, values = [1], labels = ['Known']) => ({ id, title: id, category: 'deliberately-unrelated', option: { xAxis: { data: labels }, series: [{ data: values }] } });

test('Returns selection curates current ratios and actual XIRR once, preserving missing values and order', () => {
  const ids = [
    ...['tenure', 'frequency', 'ticket', 'apr', 'score', 'cohort'].map(id => `reference-closed-actual-xirr-${id}`),
    ...['tenure', 'frequency', 'ticket', 'apr', 'score'].map(id => `reference-closed-${id}-netEarned-over-amount`),
    ...['tenure', 'frequency', 'ticket', 'apr', 'score'].map(id => `reference-closed-${id}-fees-over-amount`),
    'reference-tenure-netEarned-over-amount', 'reference-frequency-netEarned-over-amount', 'reference-amount-band-netEarned-over-amount',
    'reference-tenure-fees-over-amount', 'reference-frequency-fees-over-amount',
    'reference-tenure-principalReceived-over-amount', 'reference-frequency-principalReceived-over-amount',
    'reference-actual-xirr-tenure', 'reference-actual-xirr-frequency', 'reference-actual-xirr-cohort', 'reference-actual-xirr-distribution',
  ];
  const charts = ids.map(id => ({ ...chartFixture(id, [0, null], ['Known', 'Other']), tab: 'earnings', scope: 'current' }));
  const historical = { charts: charts.map(chart => ({ ...chart, option: { series: [{ data: [999] }] } })) };
  const result = { charts: [...charts].reverse().concat(charts[0], { ...chartFixture('reference-unselected'), tab: 'earnings', scope: 'current' }) };
  assert.deepEqual(selectPortfolioCharts(result, 'returns', historical), charts);
  assert.deepEqual(selectPortfolioCharts({ charts: [] }, 'returns', historical), []);
  assert.deepEqual(selectPortfolioCharts({ charts: charts.map(chart => ({ ...chart, scope: 'history' })) }, 'returns', historical), []);
  const id = ids[0];
  const invalid = [
    { ...chartFixture(id, [null, NaN, Infinity]), tab: 'earnings', scope: 'current' },
    { ...chartFixture(id, [1], [' Missing ']), tab: 'earnings', scope: 'current' },
    { ...chartFixture(id, [null, 1], ['Known', 'Unknown']), tab: 'earnings', scope: 'current' },
    { ...charts[0], unavailableReason: 'Insufficient fields' }, { ...charts[0], suppressed: true },
  ];
  assert.deepEqual(selectPortfolioCharts({ charts: invalid }, 'returns'), []);
  assert.deepEqual(selectPortfolioCharts({ charts: [...invalid, charts[0], charts[0]] }, 'returns'), [charts[0]]);
});

test('Returns selection consumes real reference-builder contracts without synthesizing unavailable XIRR', () => {
  const input = fixture().input;
  input.loans = [{ ...input.loans[0], amount: 100, netEarned: 0, fees: 2, principalReceived: 50, tenureMonths: 12, attributes: { repaymentFrequency: 'Monthly' } }];
  const result = analyze(parseImport(JSON.stringify(input)).rows, { asOf: '2026-11-30' });
  const selected = selectPortfolioCharts(result, 'returns');
  assert.deepEqual(selected.map(chart => chart.id), [
    'reference-tenure-netEarned-over-amount', 'reference-frequency-netEarned-over-amount', 'reference-amount-band-netEarned-over-amount',
    'reference-tenure-fees-over-amount', 'reference-frequency-fees-over-amount',
    'reference-tenure-principalReceived-over-amount', 'reference-frequency-principalReceived-over-amount',
  ]);
  assert.ok(selected.every(chart => result.charts.includes(chart)));
  input.loans[0].cashflows = [{ date: '2025-01-01', amount: -100 }, { date: '2026-01-01', amount: 110 }];
  const funded = analyze(parseImport(JSON.stringify(input)).rows, { asOf: '2026-11-30' });
  assert.ok(selectPortfolioCharts(funded, 'returns').some(chart => chart.id === 'reference-actual-xirr-tenure'));
});

test('Returns selection separates closed pooled evidence from incomplete open lives and historical captures', () => {
  const input = fixture().input;
  input.loans = [
    { id: 'closed', status: 'CLOSED', amount: 100, netEarned: 10, fees: 0, tenureMonths: 12, apr: 12, attributes: { currency: 'INR', repaymentFrequency: 'Monthly', creditScore: 720 }, cashflows: [{ date: '2025-01-01', amount: -100 }, { date: '2026-01-01', amount: 110 }] },
    { id: 'open', status: 'OPEN', amount: 100, netEarned: 900, fees: 99, tenureMonths: 12, apr: 12, attributes: { currency: 'INR', repaymentFrequency: 'Monthly', creditScore: 720 }, cashflows: [{ date: '2025-01-01', amount: -100 }, { date: '2026-01-01', amount: 1000 }] },
  ];
  const current = analyze(parseImport(JSON.stringify(input)).rows, { asOf: '2026-11-30' });
  const selected = selectPortfolioCharts(current, 'returns', { charts: [] });
  const closed = selected.find(chart => chart.id === 'reference-closed-actual-xirr-tenure');
  assert.ok(Math.abs(closed.table.rows[0][1] - 10) < 1e-8);
  assert.deepEqual(closed.table.rows[0].slice(2, 7), [2, 1, 1, 0, 1]);
  assert.equal(new Set(selected.map(chart => chart.id)).size, selected.length);
  assert.ok(selected.some(chart => chart.id === 'reference-actual-xirr-tenure'));
  input.loans = input.loans.filter(row => row.status === 'OPEN');
  const open = analyze(parseImport(JSON.stringify(input)).rows, { asOf: '2026-11-30' });
  assert.equal(selectPortfolioCharts(open, 'returns', current).some(chart => chart.id.startsWith('reference-closed-')), false);
  const unavailable = open.referenceRequirements.find(item => item.id === 'reference-closed-actual-xirr-tenure');
  assert.deepEqual(unavailable.table.rows[0].slice(1, 7), [null, 1, 0, 0, 0, 1]);
});

 test('NPA selection includes supported financial matrices and coverage from only the chosen capture', () => {
   const make = npa => {
     const rows = Array.from({ length: 10 }, (_, i) => ({ ...fixture().snapshot.rows[0], id: `synthetic-${i}`,
       amount: 1000, tenureMonths: 12, apr: 12, disbursementDate: '2026-01-01',
       attributes: { currency: 'INR', repaymentFrequency: 'Monthly', creditScore: 720 },
       outcome: { npa, observedAt: '2026-10-20', source: 'Observed ledger' } }));
     return analyze(rows, { asOf: '2026-11-30' });
   };
   const current = make(false), history = make(true);
   const selected = selectOverviewNpa(current, history);
   for (const id of ['reference-frequency-tenure-npa', 'reference-ticket-tenure-npa', 'reference-apr-tenure-npa', 'reference-cohort-score-npa', 'reference-npa-category-coverage']) {
     const selectedChart = selected.charts.find(chart => chart.id === id);
     assert.ok(selectedChart, id);
     assert.ok(history.charts.includes(selectedChart));
     assert.ok(!current.charts.includes(selectedChart));
   }
   const heatmap = selected.charts.find(chart => chart.id === 'reference-frequency-tenure-npa');
   assert.equal(heatmap.table.rows.find(row => row[3] === 10)[2], 100);
   const insufficient = make(false);
   const unusable = { ...heatmap, visual: { ...heatmap.visual, xLabels: ['Missing'], yLabels: ['12'], cells: [{ x: 0, y: 0, value: 0, count: 10 }] } };
   assert.equal(selectOverviewNpa(insufficient, { charts: [unusable] }).charts.length, 0);
   assert.ok(selectOverviewNpa(current).charts.every(chart => current.charts.includes(chart)));
 });

test('NPA keeps wholly suppressed cohort coverage table-only and discloses only its chosen source requirements', () => {
  const cohort = { ...chartFixture('cohort-outcomes', [null], ['2026-01']), unavailableReason: 'Below 10 known outcomes', coverageLabel: 'Known outcomes', coverage: [{ group: '2026-01', present: 4, total: 6 }] };
  const currentRequirement = { id: 'reference-npa-tenure', family: 'Current only', fields: ['tenureMonths'], reason: 'Current missing' };
  const historicalRequirement = { id: 'reference-score-tenure-npa', family: 'Historical only', fields: ['creditScore', 'tenureMonths'], reason: 'Historical missing' };
  const current = { charts: [], referenceRequirements: [currentRequirement] };
  const history = { charts: [cohort, cohort], referenceRequirements: [historicalRequirement] };
  assert.deepEqual(selectOverviewNpa(current, history).charts, [cohort]);
  assert.deepEqual(selectOverviewNpa(current, history).unavailable, [historicalRequirement]);
  assert.deepEqual(selectOverviewNpa(current).unavailable, [currentRequirement]);
  assert.deepEqual(selectOverviewNpa(current, { charts: [{ ...cohort, option: { series: [{ data: [42] }] } }] }).charts, []);
});

test('Returns & NPA is the default first tab and mounts curated NPA only while active', (t) => {
  class TestNode {
    constructor(tag) { this.tag = tag; this.children = []; this.attributes = {}; this.listeners = {}; this.dataset = {}; }
    append(...children) { this.children.push(...children); }
    prepend(...children) { this.children.unshift(...children); }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(key, value) { this.listeners[key] = value; }
  }
  const originalDocument = globalThis.document;
  globalThis.document = { createElement: tag => new TestNode(tag), createTextNode: text => ({ textContent: text }), getElementById: () => null };
  t.after(() => { if (originalDocument === undefined) delete globalThis.document; else globalThis.document = originalDocument; });
  const descendants = node => [node, ...(node.children || []).flatMap(descendants)];
  const current = fixture('11'), history = fixture();
  const earnings = { ...chartFixture('reference-tenure-netEarned-over-amount'), tab: 'earnings', scope: 'current' };
  const npa = { ...chartFixture('reference-npa-tenure'), tab: 'history', scope: 'history' };
  const state = { snapshot: current.snapshot, rows: current.snapshot.rows, filters: { asOf: '2026-11-30' },
    result: { summary: { count: 1, openCount: 1, closedCount: 0 }, coverage: [], charts: [earnings], insights: [] },
    history: { snapshot: history.snapshot, result: { summary: { count: 1 }, charts: [npa], insights: [] } } };
  const rendered = [];
  const views = createPortfolioViews({ state, render() {}, openImport() {}, downloadTemplate() {}, chartPanel(chart) { rendered.push(chart); return new TestNode('figure'); } });
  const tree = views.overviewView();
  const tabs = descendants(tree).filter(node => node.attributes?.role === 'tab');
  assert.deepEqual(tabs.map(node => node.id), ['returns', ...portfolioTabs].map(id => `portfolio-tab-${id}`));
  assert.equal(tabs[0].textContent, 'Returns & NPA');
  assert.equal(tabs[0].attributes['aria-selected'], 'true');
  assert.deepEqual(rendered, [earnings, npa]);
  const text = descendants(tree).map(node => node.textContent || '').join(' ');
  assert.ok(text.includes(`Current capture: ${current.snapshot.capturedAt}`));
  assert.ok(text.includes(`Historical capture: ${history.snapshot.capturedAt}`));
  for (const tab of ['exposure', 'history']) {
    state.portfolioTab = tab;
    rendered.length = 0;
    const other = views.overviewView();
    assert.equal(descendants(other).some(node => node.textContent === 'Which financial categories have more observed NPA?'), false);
    assert.equal(rendered.includes(npa), false);
    assert.equal(rendered.includes(earnings), false);
  }
});

test('selection excludes unknown-only, unavailable, suppressed and nonfinite plots without dropping valid zeroes', () => {
  const exposure = chartFixture('exposure', [0]);
  const result = { charts: [chartFixture('unrecognized'), exposure, chartFixture('exposure'), chartFixture('concentration', [null]), { ...chartFixture('open-closed'), unavailableReason: 'Currency mismatch' }, chartFixture('status', [1], [' Missing ']), chartFixture('dimension-attributes.custom', [null, 1], ['Known', 'unknown'])] };
  assert.deepEqual(selectPortfolioCharts(result, 'exposure'), [exposure]);
  assert.deepEqual(selectPortfolioCharts(result, 'risk'), []);
  assert.deepEqual(selectPortfolioCharts(result, 'unknown'), []);
  const history = { charts: [{ ...chartFixture('observed-outcomes'), suppressed: true }, chartFixture('demographic-gender', [null]), chartFixture('overdue', [1], ['unknown'])] };
  assert.deepEqual(selectPortfolioCharts(result, 'history', history), []);
});

test('all supported fixed and comparison contracts are classified once without quotas or category guesses', () => {
  const fixed = {
    exposure: ['status', 'open-closed', 'exposure', 'concentration'], repayment: ['cashflows'],
    earnings: ['receipts-fees', 'earnings', 'realized-xirr'], risk: ['apr', 'risk-probability', 'dimension-attributes.custom'],
    tenure: ['tenure', 'cohort', 'cohort-counts'],
    history: ['overdue', 'outcome-coverage', 'observed-outcomes', 'cohort-outcomes', 'demographic-ageBand', 'demographic-incomeBand', 'demographic-gender', 'demographic-borrowerType'], coverage: ['data-coverage'],
  };
  const metrics = { amount: 'exposure', outstanding: 'exposure', principalReceived: 'repayment', netReceived: 'repayment', principalRecovery: 'repayment', receiptsToInvested: 'repayment', interestReceived: 'earnings', fees: 'earnings', netEarned: 'earnings', interestToInvested: 'earnings', feesToInvested: 'earnings', feesToInterest: 'earnings', earnedToInvested: 'earnings', npaCount: 'history', npaRate: 'history' };
  const expected = new Map(Object.entries(fixed).flatMap(([tab, ids]) => ids.map((id) => [id, tab])));
  const charts = [...expected.keys()].map((id) => chartFixture(id));
  for (const dimension of ['status', 'cohort', 'tenure', 'apr', 'creditScore', 'riskBand', 'ageBand', 'incomeBand', 'gender', 'borrowerType']) {
    for (const [metric, metricTab] of Object.entries(metrics)) {
      const id = dimension === 'riskBand' && metric === 'amount' ? 'dimension-attributes.riskBand' : `comparison-${dimension}-${metric}`;
      charts.push({ ...chartFixture(id), comparison: { dimension, metric } });
      expected.set(id, metricTab === 'history' ? 'history' : ['cohort', 'tenure'].includes(dimension) ? 'tenure' : ['apr', 'creditScore', 'riskBand'].includes(dimension) ? 'risk' : metricTab);
    }
  }
  const result = { charts };
  const selected = portfolioTabs.flatMap((tab) => selectPortfolioCharts(result, tab, result).map((chart) => {
    assert.equal(expected.get(chart.id), tab, chart.id);
    assert.ok(charts.includes(chart), 'Analyzer objects are preserved');
    return chart.id;
  }));
  assert.deepEqual(new Set(selected), new Set(expected.keys()));
  assert.equal(selected.length, expected.size);
});

test('historical outcomes and DPD require explicit history while monetary charts stay current', () => {
  const historical = fixture();
  historical.input.loans = Array.from({ length: 10 }, (_, index) => ({ ...historical.input.loans[0], id: `historical-${index}`, amount: 900, netEarned: 90, daysPastDue: 95, disbursementDate: '2026-01-01' }));
  const historicalResult = analyze(parseImport(JSON.stringify(historical.input)).rows, { asOf: '2026-10-20' });
  const currentResult = analyze(fixture('11').snapshot.rows, { asOf: '2026-11-20' });
  const selected = selectPortfolioCharts(currentResult, 'history', historicalResult);
  assert.ok(selected.some((chart) => chart.id === 'observed-outcomes'));
  assert.ok(selected.some((chart) => chart.id === 'overdue'));
  assert.ok(selected.every((chart) => historicalResult.charts.includes(chart)));
  assert.equal(selected.some((chart) => currentResult.charts.includes(chart)), false);
  assert.equal(selected.some((chart) => ['exposure', 'earnings', 'cohort', 'receipts-fees', 'comparison-status-amount'].includes(chart.id)), false);
  assert.deepEqual(selectPortfolioCharts(currentResult, 'history'), []);
  const all = portfolioTabs.flatMap((tab) => selectPortfolioCharts(currentResult, tab, historicalResult));
  assert.equal(new Set(all.map((chart) => chart.id)).size, all.length);
  for (const tab of portfolioTabs.filter((id) => id !== 'history')) {
    const charts = selectPortfolioCharts(currentResult, tab, historicalResult);
    assert.ok(charts.every((chart) => currentResult.charts.includes(chart)));
    assert.ok(charts.every((chart) => chart.id !== 'overdue' && !['npaCount', 'npaRate'].includes(chart.comparison?.metric)));
  }
});
