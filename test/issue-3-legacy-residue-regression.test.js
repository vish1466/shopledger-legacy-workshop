const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { dirname } = require('node:path');
const { compileFunction } = require('node:vm');
const dates = require('../lib/dates');
const ledger = require('../lib/ledger');
const reports = require('../lib/reports');

const timestamp = '2022-03-15T09:00:00.000Z';

// Totals and history come from replaying 100.01 cash payments on ledger revision
// 68c85a9e1cb97c470b4bfd9d1a3f99488cec8639 and reloading the serialized datastore.
function historicalFixture(count, totalSettled, balance) {
  const settlements = Array.from({ length: count }, (_, index) => ({
    id: 500 + count - index, customerId: 1, customerName: 'Synthetic account',
    date: '14/03/2022', amount: 100.01, mode: 'cash', note: 'Legacy receipt'
  }));
  return JSON.stringify({
    orders: [], products: [], auditLog: [], settlements,
    nextOrderId: 1001, nextSettlementId: 501 + count,
    customers: [{ id: 1, name: 'Synthetic account', openingBalance: 20000, totalBilled: 0, totalSettled, balance }]
  });
}

function loadModule(path, overrides, clock = Date) {
  const filename = require.resolve(path);
  const localRequire = createRequire(filename);
  const loaded = { exports: {} };
  const run = compileFunction(readFileSync(filename, 'utf8'),
    ['require', 'module', 'exports', '__dirname', 'Date'], { filename });
  run(id => Object.hasOwn(overrides, id) ? overrides[id] : localRequire(id),
    loaded, loaded.exports, dirname(filename), clock);
  return loaded.exports;
}

function customerRoutes(serialized) {
  const writes = [];
  const memoryFs = {
    readFileSync: () => serialized,
    writeFileSync: (_path, json) => {
      serialized = json;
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
  loadModule('../routes/customers', { express: { Router: () => router }, '../lib/store': store });
  return {
    writes,
    persisted: () => JSON.parse(serialized),
    request(key, req = {}) {
      let status = 200;
      let body;
      handlers.get(key)(req, {
        status(code) {
          status = code;
          return this;
        },
        json(value) {
          body = JSON.parse(JSON.stringify(value));
        }
      });
      return { status, body };
    }
  };
}

test('Regression: a cent settles after 100 baseline payments of 100.01 without rewriting history', t => {
  t.mock.method(dates, 'today', () => '15/03/2022');
  const api = customerRoutes(historicalFixture(100, 10001.000000000016, 9999));
  const before = api.persisted();
  assert.equal(before.customers[0].totalSettled, 10001.000000000016);
  assert.equal(before.settlements.length, 100);
  assert.equal(before.nextSettlementId, 601);

  const response = api.request('POST /customers/:id/settle', {
    params: { id: '1' }, body: { amount: 0.01, mode: 'cash', note: 'New synthetic receipt' }
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));

  const saved = api.persisted();
  const fresh = api.request('GET /customers');
  assert.equal(fresh.status, 200);
  assert.equal(response.body.ok, true);
  for (const customer of [response.body.customer, saved.customers[0], fresh.body.customers[0]]) {
    assert.equal(customer.totalSettled, 10001.01);
    assert.equal(customer.balance, 9998.99);
  }
  assert.equal(reports.getDashboardSummary(saved).totalKhataReceivable, 9998.99);

  const entry = {
    id: 601, customerId: 1, customerName: 'Synthetic account', date: '15/03/2022',
    amount: 0.01, mode: 'cash', note: 'New synthetic receipt'
  };
  assert.deepEqual(response.body.settlement, entry);
  assert.deepEqual(saved.settlements, [entry, ...before.settlements]);
  assert.deepEqual(fresh.body.settlements, saved.settlements.slice(0, 25));
  assert.equal(saved.nextSettlementId, 602);
  assert.deepEqual(saved.auditLog, [
    { ts: timestamp, action: 'KHATA_SETTLEMENT', details: 'Synthetic account settled ₹0.01 via CASH' }
  ]);
  assert.deepEqual(api.writes, [saved]);
});

test('stored residue from 1,000 baseline payments fits the approved floor', () => {
  const db = JSON.parse(historicalFixture(1000, 100009.99999999863, -80010));
  const result = ledger.recordSettlement(db, 1, 0.01);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.customer.totalSettled, 100010.01);
  assert.equal(result.customer.balance, -80010.01);
});

test('stored residue from 10,000 baseline payments exceeds the tolerance and leaves state unchanged', () => {
  const db = JSON.parse(historicalFixture(10000, 1000100.0000000779, -980100));
  const before = structuredClone(db);
  const result = ledger.recordSettlement(db, 1, 0.01);
  assert.equal(result.ok, false);
  assert.match(result.error, /\S/);
  assert.deepEqual(db, before);
});
