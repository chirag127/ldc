import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const spec = JSON.parse(await readFile(new URL('../openapi/upstream.json', import.meta.url), 'utf8'));
const methods = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace']);
const operations = Object.entries(spec.paths).flatMap(([path, item]) =>
  Object.entries(item).filter(([method]) => methods.has(method))
    .map(([method, operation]) => ({ path, method, ...operation })));

function visit(value, callback) {
  if (!value || typeof value !== 'object') return;
  callback(value);
  for (const child of Object.values(value)) visit(child, callback);
}

function resolve(ref) {
  assert.match(ref, /^#\//, 'Only internal references are permitted');
  let value = spec;
  for (const part of ref.slice(2).split('/')) {
    const key = decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~');
    assert.ok(value && Object.hasOwn(value, key), `Unresolved reference: ${ref}`);
    value = value[key];
  }
  return value;
}

function dereference(value) {
  const seen = new Set();
  while (value?.$ref) {
    assert.ok(!seen.has(value.$ref), `Circular alias: ${value.$ref}`);
    seen.add(value.$ref);
    value = resolve(value.$ref);
  }
  return value;
}

const authIds = new Set(['refreshAccessToken', 'sendOtp', 'verifyOtp']);

test('operation IDs are unique and only evidenced read/authentication routes are exposed', () => {
  assert.equal(spec.openapi, '3.1.0');
  const ids = operations.map(operation => operation.operationId);
  assert.ok(ids.every(id => typeof id === 'string' && id.length > 0));
  assert.equal(new Set(ids).size, ids.length);
  const expected = [
    'get /ios/retail-investor/v5/web/account-status',
    'get /ims/retail-investor/v5/web/account-balance',
    'get /ims/retail-investor/v5/web/wallet-details',
    'get /ims/retail-investor/v5/web/other-portfolio',
    'post /ims/retail-investor/v6/web/portfolio',
    'post /ims/retail-investor/v7/web/portfolio-loan-list',
    'post /ims/retail-investor/v7/web/available-loans',
    'get /ims/retail-investor/v5/web/available-loan-filters',
    'get /ims/retail-investor/v5/web/available-loan-details',
    'get /ims/retail-investor/v6/web/borrower-details',
    'post /ims/retail-investor/v5/web/bulk-lending/calculate-illustrative-returns',
    'get /ims/retail-investor/v7/web/orders/order-list',
    'get /ims/retail-investor/v7/web/orders/loan-list',
    'get /ims/retail-investor/v8/web/repayment-summary',
    'post /ims/retail-investor/v8/web/repayment-summary',
    'post /ims/retail-investor/v7/web/transactions-list',
    'post /ios/common/generate-token',
    'post /ios/retail-investor/v5/web/send-otp',
    'post /ios/retail-investor/v5/web/verify-otp',
  ];
  assert.deepEqual(operations.map(op => `${op.method} ${op.path}`).sort(), expected.sort());
});

test('all internal references resolve without external dependencies', () => {
  visit(spec, value => {
    if (Object.hasOwn(value, '$ref')) assert.notEqual(resolve(value.$ref), undefined);
  });
});

test('Token authentication and challenge/refresh credentials are required together, not alternatives', () => {
  const schemes = spec.components.securitySchemes;
  assert.equal(schemes.TokenAuth.type, 'http');
  assert.equal(schemes.TokenAuth.scheme.toLowerCase(), 'token');
  for (const [name, header] of Object.entries({
    LdcKey: 'x-ldc-key', RefreshKey: 'x-lrt-key', VerificationKey: 'x-lvc-key',
  })) {
    assert.equal(schemes[name].type, 'apiKey');
    assert.equal(schemes[name].in, 'header');
    assert.equal(schemes[name].name, header);
  }
  const special = {
    refreshAccessToken: { LdcKey: [], RefreshKey: [] },
    sendOtp: { LdcKey: [] },
    verifyOtp: { LdcKey: [], VerificationKey: [] },
  };
  for (const op of operations) {
    assert.deepEqual(op.security ?? spec.security,
      [special[op.operationId] ?? { LdcKey: [], TokenAuth: [] }], op.operationId);
    if (authIds.has(op.operationId)) {
      assert.equal(op.method, 'post');
      assert.equal(op['x-side-effects'].requiresExplicitConsent, true);
      assert.equal(op['x-side-effects'].automaticRetry, false);
      assert.notEqual(op['x-read-only'], true);
    } else {
      assert.equal(op['x-read-only'], true);
      assert.equal(op['x-side-effects'].kind, 'none-evidenced');
    }
  }
  const kinds = operations.filter(op => authIds.has(op.operationId)).map(op => op['x-side-effects'].kind);
  assert.equal(new Set(kinds).size, authIds.size, 'Each authentication side effect must remain distinct');
});

test('unverified response schemas never fabricate required fields or close unknown objects', () => {
  function inspectSchema(schema, seen = new Set()) {
    if (!schema || typeof schema !== 'object') return;
    if (schema.$ref) {
      if (seen.has(schema.$ref)) return;
      seen.add(schema.$ref);
      inspectSchema(resolve(schema.$ref), seen);
    }
    assert.ok(!schema.required?.length, 'Source-inferred responses cannot require fields');
    assert.notEqual(schema.additionalProperties, false, 'Unknown response fields must survive');
    assert.notEqual(schema.unevaluatedProperties, false, 'Unknown response fields must survive');
    for (const child of Object.values(schema)) inspectSchema(child, seen);
  }
  for (const op of operations) {
    assert.equal(op['x-evidence'].status, 'source-inferred');
    assert.equal(op['x-evidence'].liveVerified, false);
    assert.equal(op['x-unverified'], true);
    for (const rawResponse of Object.values(op.responses)) {
      const response = dereference(rawResponse);
      assert.match(response.description, /unverified/i);
      for (const media of Object.values(response.content ?? {})) inspectSchema(media.schema);
    }
  }
});

test('pagination uses client bounds and transaction reads cannot request email dispatch', () => {
  const paginated = new Set(['getPortfolioLoans', 'getAvailableLoans', 'getOrders', 'getOrderLoans', 'getTransactions']);
  for (const op of operations.filter(op => paginated.has(op.operationId))) {
    const properties = op.requestBody
      ? dereference(op.requestBody.content['application/json'].schema).properties
      : Object.fromEntries(op.parameters.map(dereference).map(parameter => [parameter.name, parameter.schema]));
    const start = dereference(properties.start);
    const pageSize = dereference(properties.page_size);
    assert.equal(start.type, 'integer', op.operationId);
    assert.equal(start.minimum, 0, op.operationId);
    assert.equal(pageSize.type, 'integer', op.operationId);
    assert.equal(pageSize.minimum, 1, op.operationId);
    assert.equal(pageSize.maximum, 20, op.operationId);
  }
  const transactions = operations.find(op => op.operationId === 'getTransactions');
  const schema = dereference(transactions.requestBody.content['application/json'].schema);
  assert.equal(dereference(schema.properties.send_email).const, false);
  assert.ok(schema.required.includes('send_email'));
});
