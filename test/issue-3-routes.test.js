const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { dirname } = require('node:path');
const { compileFunction } = require('node:vm');
const dates = require('../lib/dates');

const timestamp = '2022-03-15T09:00:00.000Z';

function loadModule(path, overrides, clock = Date) {
  const filename = require.resolve(path);
  const localRequire = createRequire(filename);
  const loaded = { exports: {} };
  const run = compileFunction(readFileSync(filename, 'utf8'),
    ['require', 'module', 'exports', '__dirname', 'Date'], { filename });
  run((id) => Object.hasOwn(overrides, id) ? overrides[id] : localRequire(id),
    loaded, loaded.exports, dirname(filename), clock);
  return loaded.exports;
}

function routeFixture(path, seed) {
  let saved = JSON.stringify(seed);
  const writes = [];
  const memoryFs = {
    readFileSync: () => saved,
    writeFileSync: (_path, json) => {
      saved = json;
      writes.push(JSON.parse(json));
    }
  };
  class FixedDate extends Date {
    constructor() {
      super(timestamp);
    }
  }
  const store = loadModule('../lib/store', { fs: memoryFs }, FixedDate);
  const handlers = new Map();
  const router = {
    get: (url, handler) => handlers.set('GET ' + url, handler),
    post: (url, handler) => handlers.set('POST ' + url, handler)
  };
  loadModule(path, { express: { Router: () => router }, '../lib/store': store });

  return {
    writes,
    persisted: () => JSON.parse(saved),
    request(key, req = {}) {
      let statusCode = 200;
      let body;
      handlers.get(key)(req, {
        status(code) {
          statusCode = code;
          return this;
        },
        json(value) {
          body = JSON.parse(JSON.stringify(value));
        }
      });
      return { statusCode, body };
    }
  };
}

function customerFixture(totals = {}) {
  return {
    products: [], orders: [], nextOrderId: 1001, nextSettlementId: 502,
    customers: [{
      id: 1, name: 'Synthetic account',
      openingBalance: 450, totalBilled: 1982.01, totalSettled: 1200, ...totals
    }],
    settlements: [{ id: 501, customerId: 1, date: '01/03/2022', amount: 1200 }],
    auditLog: [{ action: 'SYNTHETIC_SEED' }]
  };
}

function settle(api, body, id = '1') {
  return api.request('POST /customers/:id/settle', { params: { id }, body });
}

test('history returns HTTP 400 errors for invalid query dates and reversed ranges', () => {
  const api = routeFixture('../routes/orders', {
    orders: [{ id: 1, date: '15/01/2022' }]
  });
  for (const query of [
    { from: 'nonsense' }, { to: 'nonsense' }, { from: '2022-01-20', to: '2022-01-10' }
  ]) {
    const result = api.request('GET /orders', { query });
    assert.equal(result.statusCode, 400);
    assert.match(result.body.error, /\S/);
  }
  assert.equal(api.writes.length, 0);
});

test('settlement returns 201 and saves ordered history, IDs, metadata and audit before fresh reads', (t) => {
  t.mock.method(dates, 'today', () => '15/03/2022');
  const seed = customerFixture();
  const api = routeFixture('../routes/customers', seed);
  const first = settle(api, { amount: 500, mode: 'cash', note: 'Synthetic receipt' });
  const firstEntry = {
    id: 502, customerId: 1, customerName: 'Synthetic account', date: '15/03/2022',
    amount: 500, mode: 'cash', note: 'Synthetic receipt'
  };
  assert.deepEqual(first, {
    statusCode: 201,
    body: {
      ok: true, settlement: firstEntry,
      customer: { ...seed.customers[0], totalSettled: 1700, balance: 732.01 }
    }
  });
  assert.equal(api.writes.length, 1);
  assert.equal(api.writes[0].nextSettlementId, 503);
  assert.deepEqual(api.writes[0].settlements, [firstEntry, ...seed.settlements]);
  assert.deepEqual(api.writes[0].auditLog, [{
    ts: timestamp, action: 'KHATA_SETTLEMENT', details: 'Synthetic account settled ₹500 via CASH'
  }, ...seed.auditLog]);

  const second = settle(api, { amount: 0.25 });
  const secondEntry = { ...firstEntry, id: 503, amount: 0.25, mode: 'upi', note: 'Khata settlement' };
  assert.equal(second.statusCode, 201);
  assert.deepEqual(second.body.settlement, secondEntry);
  assert.equal(api.writes.length, 2);
  assert.equal(api.persisted().nextSettlementId, 504);
  assert.deepEqual(api.persisted().auditLog[0], {
    ts: timestamp, action: 'KHATA_SETTLEMENT', details: 'Synthetic account settled ₹0.25 via UPI'
  });
  const list = api.request('GET /customers');
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.body.settlements, [secondEntry, firstEntry, ...seed.settlements]);
  assert.equal(list.body.customers[0].totalSettled, 1700.25);
  assert.equal(list.body.customers[0].balance, 731.76);
  assert.equal(list.body.customers[0].balance, second.body.customer.balance);
  assert.equal(api.writes.length, 2);
});

test('settlement failures return an error field and leave persisted data untouched', () => {
  const seed = customerFixture();
  const api = routeFixture('../routes/customers', seed);
  assert.deepEqual(settle(api, { amount: 0 }), {
    statusCode: 400, body: { error: 'Settlement amount must be greater than zero' }
  });
  assert.deepEqual(settle(api, { amount: 500 }, '999'), {
    statusCode: 400, body: { error: 'Customer not found' }
  });
  assert.equal(api.writes.length, 0);
  assert.deepEqual(api.persisted(), seed);
});

test('the reported string payment returns 201 and persists the corrected balance', (t) => {
  t.mock.method(dates, 'today', () => '15/03/2022');
  const api = routeFixture('../routes/customers', customerFixture());
  const response = settle(api, { amount: '500' });
  const listed = api.request('GET /customers').body.customers[0];
  assert.equal(response.statusCode, 201);
  assert.equal(api.writes.length, 1);
  assert.equal(response.body.settlement.amount, 500);
  assert.equal(api.persisted().auditLog[0].action, 'KHATA_SETTLEMENT');
  for (const customer of [response.body.customer, api.persisted().customers[0], listed]) {
    assert.equal(customer.totalSettled, 1700);
    assert.equal(customer.balance, 732.01);
  }
});

test('legacy string totals produce matching, correct settlement and list balances', (t) => {
  t.mock.method(dates, 'today', () => '15/03/2022');
  const cases = [
    { openingBalance: '450' },
    { totalBilled: '1982.01' },
    { totalSettled: '1200' },
    { openingBalance: '450', totalBilled: '1982.01', totalSettled: '1200' }
  ];
  for (const totals of cases) {
    const api = routeFixture('../routes/customers', customerFixture(totals));
    const response = settle(api, { amount: 500 });
    const listed = api.request('GET /customers').body.customers[0];
    assert.equal(response.statusCode, 201);
    for (const customer of [response.body.customer, listed]) {
      assert.equal(customer.totalSettled, 1700);
      assert.equal(customer.balance, 732.01);
    }
  }
});

test('missing settled total rejects settlement and preserves the existing list projection', () => {
  const api = routeFixture('../routes/customers', customerFixture({ totalSettled: undefined }));
  const before = api.persisted();
  const response = settle(api, { amount: 500 });
  assert.equal(response.statusCode, 400);
  assert.match(response.body.error, /\S/);
  assert.equal(api.writes.length, 0);
  assert.deepEqual(api.persisted(), before);
  const listed = api.request('GET /customers').body.customers[0];
  assert.equal(listed.totalSettled, 0);
  assert.equal(listed.balance, 2432.01);
});
